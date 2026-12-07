#!/bin/zsh -f
# Run from a clean environment. Keep tunnel credentials out of the CallBot process.
set -eu
umask 077
cd "${0:A:h:h}"
profile="$PWD/.env.chief-acceptance"
tc="$PWD/.data/chief-acceptance/bin/tunnel-client"
host=$(cat .data/chief-acceptance/discovery/resource-host)
[[ "$host" =~ '^chief-[a-f0-9]{32}\.internal$' ]] || exit 1
export DOTENV_CONFIG_PATH="$profile"
issuer=$(node --env-file="$profile" --input-type=module - "$host" <<'JS'
import {parseEnv} from './dist/config/env.js';
const e=parseEnv(process.env);
if(e.ASSISTANT_MODE!=='dot'||!e.ENABLE_DOT_MCP||!e.DOT_MCP_LOCAL_PORT||
   e.DOT_MCP_RESOURCE!=='https://'+process.argv[2]+'/mcp'||!e.SPEECH_LOCAL_ONLY||
   !e.ENABLE_VOICE_INPUT||!e.ENABLE_VOICE_REPLIES||e.STT_PROVIDER!=='whisper-local'||!['piper','kokoro'].includes(e.TTS_PROVIDER)||
   e.TELEGRAM_MODE!=='polling') throw Error('Acceptance profile failed preflight');
const webhook=await fetch('https://api.telegram.org/bot'+e.TELEGRAM_BOT_TOKEN+'/getWebhookInfo',
  {redirect:'error',signal:AbortSignal.timeout(8000)}).then(r=>r.json()).catch(()=>null);
if(!webhook?.ok||webhook.result.url) throw Error('Telegram polling preflight failed');
console.log(new URL(e.DOT_OAUTH_ISSUER).origin);
JS
)
read -r 'CONTROL_PLANE_TUNNEL_ID?chief-callbot tunnel ID: '
[[ "$CONTROL_PLANE_TUNNEL_ID" =~ '^tunnel_([a-z0-9]{4}_)?[a-z0-9]{32}$' ]] || exit 1
dir=$(mktemp -d /tmp/chief-live.XXXXXXXX)
bot_pid=''
cleanup() {
  if [[ -n "$bot_pid" ]]; then kill -TERM "$bot_pid" 2>/dev/null || true; wait "$bot_pid" 2>/dev/null || true; fi
  for file in key.pem cert.pem mcp.sock callback-origin.candidate; do [[ ! -e "$dir/$file" ]] || unlink "$dir/$file"; done
  rmdir "$dir"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=CallBot private acceptance' -addext "subjectAltName=DNS:$host" -keyout "$dir/key.pem" -out "$dir/cert.pem" > /dev/null 2>&1
DOT_MCP_TLS_DIR="$dir" node --env-file="$profile" dist/server.js &
bot_pid=$!
for n in {1..150}; do [[ -S "$dir/mcp.sock" ]] && break; kill -0 "$bot_pid"; sleep 0.1; done
target="https://$host/mcp"
curl_args=(--max-time 5 --unix-socket "$dir/mcp.sock" --noproxy '*' --cacert "$dir/cert.pem")
curl "${curl_args[@]}" -fsS "https://$host/.well-known/oauth-protected-resource/mcp" |
  node --input-type=module -e 'let s="";for await(const c of process.stdin)s+=c; if(JSON.parse(s).resource!==process.argv[1])process.exit(1)' "$target"
[[ "$(curl "${curl_args[@]}" -s -o /dev/null -w '%{http_code}' -X POST "$target")" == 401 ]]
[[ "$(curl "${curl_args[@]}" -s -o /dev/null -w '%{http_code}' "https://$host/health/ready")" == 404 ]]
read -rs 'CONTROL_PLANE_API_KEY?Restricted tunnel runtime key (hidden): '
print
[[ -n "$CONTROL_PLANE_API_KEY" ]]
export CONTROL_PLANE_API_KEY CONTROL_PLANE_TUNNEL_ID
"$tc" run --control-plane.api-key env:CONTROL_PLANE_API_KEY --mcp.server-url "channel=main,url=$target,unix-socket=$dir/mcp.sock" --mcp.oauth-discovery auto --mcp.oauth-trusted-origin "$issuer" --ca-bundle "$dir/cert.pem" --health.listen-addr 127.0.0.1:0
