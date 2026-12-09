#!/usr/bin/env bash
set -euo pipefail
origin=${DOT_MCP_RESOURCE%/mcp}
[[ "$origin/mcp" == "$DOT_MCP_RESOURCE" && $origin == https://*.internal ]]
args=(--max-time 5 --silent --show-error --noproxy '*' --cacert /run/chief-mcp/cert.pem --unix-socket /run/chief-mcp/mcp.sock)
curl "${args[@]}" -f "$origin/.well-known/oauth-protected-resource/mcp" |
  jq -e --arg r "$DOT_MCP_RESOURCE" --arg issuer "$AUTH0_ORIGIN" '.resource==$r and (.authorization_servers|map(rtrimstr("/"))|index($issuer)!=null) and (.scopes_supported|index("callbot:bridge")!=null)' >/dev/null
[[ $(curl "${args[@]}" -o /dev/null -w '%{http_code}' -X POST "$DOT_MCP_RESOURCE") == 401 ]]
[[ $(curl "${args[@]}" -o /dev/null -w '%{http_code}' "$origin/health/ready") == 404 ]]
