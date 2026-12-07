# Phase 2.5 owner acceptance

## Cut over from the private discovery probe

For the existing `.internal` acceptance profile, keep the same tunnel, exact resource, Auth0 application and issuer. The operator's private `.env.chief-acceptance` supplies the verified owner subject, signing-key discovery and isolated storage. Keep `DOT_CALLBACK_ORIGIN` empty during tool-only acceptance. A subscription cannot register until the callback origin has been verified.

Stop the discovery launcher with Ctrl-C before running the live launcher. Keep the dedicated local databases running and use a single Telegram poller. From the repository root:

```zsh
npm run build
env -i HOME="$HOME" PATH="$PATH" /bin/zsh -f scripts/start-dot-acceptance.zsh
```

The launcher starts the actual CallBot worker, Telegram poller and owner-authenticated MCP router. The router listens on a private HTTPS Unix socket with a certificate for the logical resource hostname. It verifies metadata, anonymous rejection and diagnostic isolation before prompting for the tunnel runtime key. Operational HTTP stays on loopback. Keep the terminal open; Ctrl-C shuts down this acceptance run. The separate discovery-only launcher remains available.

In the private plugin, use **Connect** (or reconnect) and authorize the owner with PKCE and the CallBot API permission. The Auth0 API identifier must equal the resource URI. Begin with `delivery_status` on a fresh synthetic ID. An authenticated `unknown` result for that ID verifies the read path. Only after that, send `/start` in the owner's private Telegram chat and separately approve `send_test_notification`. Verify receipt on the device. A valid profile and an HTTP 401 preflight alone cannot verify the owner grant or delivery.

## Enroll the MCP Events callback

After the owner has verified a real notification, start the private acceptance launcher with the callback origin empty. In the actual Chief chat, ask Chief to monitor `callbot.instruction` in the CallBot plugin and to invoke `return_turn_response` with the original request ID for each synthetic instruction. Keep write approvals enabled. ChatGPT supplies the destination and signing secret on the authenticated `events/subscribe` request. There is no callback URL to construct from the tunnel ID, resource URI or OAuth redirect. [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)

For the first attempt CallBot saves only the first candidate HTTPS origin in `callback-origin.candidate` in the live launcher's private TLS directory. It rejects enrollment before any outbound request. Confirm the attempt in Chief's activity and the origin's provenance before setting `DOT_CALLBACK_ORIGIN` to that exact origin in the private acceptance profile. If the destination cannot be attributed to the ChatGPT callback, stop here. After restarting, ask Chief to retry monitoring. Only a successful signed challenge echo activates the subscription. Use the existing synthetic text and voice checks below to verify actual event receipt, a correlated return call, Telegram delivery and playback. Do not copy signing secrets, callback paths or full OAuth requests into chat or logs.

## 1. Create the identity provider

In the Auth0 Dashboard, open the tenant menu, create a **Development** tenant, choose **Europe** for the region and use **Free**. Under **Settings → Advanced**, enable **Resource Parameter Compatibility Profile**. Copy the tenant domain from the dashboard. Open its public discovery document and verify issuer, authorization endpoint, token endpoint, JWKS and S256 support. Preserve the trailing slash on the issuer when discovery returns one.

```sh
curl -fsS "https://$AUTH0_DOMAIN/.well-known/openid-configuration" |
  jq '{issuer,authorization_endpoint,token_endpoint,jwks_uri,code_challenge_methods_supported,token_endpoint_auth_methods_supported,authorization_response_iss_parameter_supported}'
```

OpenAI supports pre-registered clients, authorization code with S256 PKCE, and the OAuth resource parameter. Auth0 documents mapping that parameter to the API audience. Use a static public client on Free. The remaining proof of compatibility is a token accepted by CallBot from the actual ChatGPT linking flow. [OpenAI OAuth requirements](https://developers.openai.com/plugins/build/auth) · [Auth0 resource compatibility setting](https://support.auth0.com/center/s/article/mcp-audience-error-with-auth0) · [Auth0 Free registration guidance](https://community.auth0.com/t/chatgpt-cimd-authentication-on-auth0-free-public-client-with-pkce/205876)

## 2. Provision the private transport and register the API

In Platform tunnel settings, create a tunnel associated with your Platform organization **and** the ChatGPT workspace containing Chief. Creation needs Tunnels Read + Manage. The runtime key and operator need Tunnels Read + Use. Record the tunnel ID locally. OpenAI documents the hosted path as `/v1/mcp/<tunnel_id>` on a rollout-specific MCP tunnel base. The dashboard ID and the control-plane hostname are insufficient to establish the HTTPS origin. [OpenAI tunnel onboarding](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/enterprise-customer-onboarding.md#key-concept-two-different-urls)

**Verify the audience before saving the Auth0 API.** Select **Plugins → Add custom MCP server → Connection: Tunnel → chief-callbot → OAuth**. With the tunnel connected to a discovery-capable upstream, OpenAI rewrites protected-resource metadata for the connector. If connector-facing discovery is available, follow the `resource_metadata` URL advertised in its 401 challenge and read **only the JSON `resource` field**. The private listener's response and the tunnel client's local diagnostics cannot verify the hosted origin. If ChatGPT starts authorization, inspect only the decoded `resource` parameter of the initial authorization request to the issuer, before signing in. Keep full OAuth URLs, state, codes and tokens private. Check the HTTPS value ends with the documented path for the exact ID selected. Use that single unmodified value for both the Auth0 Identifier and CallBot configuration. [OpenAI tunnel OAuth discovery](https://github.com/openai/tunnel-client/blob/v0.0.22/docs/architecture.md#oauth-protected-mcp) · [OpenAI OAuth resource parameter](https://developers.openai.com/plugins/build/auth)

ChatGPT's documented form makes no promise to display the hosted URL on tunnel selection. With an unconfigured bridge, setup may stop before discovery or the OAuth redirect. In that case obtain the **OpenAI MCP tunnel base URL for the provisioned rollout**, or the full canonical resource, from the OpenAI provisioning contact or Support. Their onboarding guide lists the MCP tunnel base as an OpenAI-provided value. Keep the API form unfinished pending that evidence. The tunnel client's reference local proxy and demo server can exercise protocol behavior but cannot attest the hosted origin.

In Auth0 **Applications → APIs → Create API**, use name **CallBot**, the exact canonical resource URI as **Identifier**, and **RS256**. Add the permission `callbot:bridge`. Under **Applications → Applications**, create a **Native** application named **ChatGPT CallBot**. Select token endpoint authentication **None** and the **Authorization Code** grant. Use S256 PKCE. For a renewable connection, enable Refresh Token with rotation and offline access under the API's policy. Authorize this client for **user-delegated** access to the CallBot API and permission. Keep machine grants disabled.

Create the owner under **User Management → Users** in a dedicated database connection. Disable public signup on that connection and enable only this connection for the ChatGPT client. Disable unrelated social and database connections for the client. Copy the owner's exact stable **user_id** locally into `DOT_OAUTH_SUBJECT`. For an issuer-side restriction, create and deploy a **post-login** Action, attach it to the Login flow, and set its two Action secrets locally to this application's client ID and this owner's user ID. This condition denies other users of that client and leaves other applications alone. CallBot independently verifies the same subject on every MCP request.

```js
exports.onExecutePostLogin = async (event, api) => {
  if (event.client.client_id === event.secrets.CALLBOT_CLIENT_ID &&
      event.user.user_id !== event.secrets.CALLBOT_OWNER_SUB) {
    api.access.deny('This connection is restricted to its owner.');
  }
};
```

## 3. Complete the private local profile

The prepared `.env.chief-acceptance` is gitignored, mode 0600, with its own encryption key, Telegram owner credentials copied from the local configuration, isolated database and queue settings, `ASSISTANT_MODE=dot`, polling, local-only Whisper/Piper and optional integrations disabled. Edit the file in a local editor. Keep the existing key for this acceptance database.

| Setting or endpoint | Required value |
| --- | --- |
| `DOT_MCP_RESOURCE` | Same canonical HTTPS resource URI as Auth0 API Identifier |
| `DOT_OAUTH_ISSUER` | Exact discovery `issuer` |
| `DOT_OAUTH_JWKS_URL` | Discovery `jwks_uri`, normally `https://<tenant-domain>/.well-known/jwks.json` |
| `DOT_OAUTH_SUBJECT` | Auth0 owner user ID |
| `DOT_CALLBACK_ORIGIN` | Exact HTTPS **origin** verified for the OpenAI event callback. Leave empty for notification-only testing. Subscription verification fails closed until configured. This is separate from the OAuth redirect. |
| Auth0 authorization and token endpoints | Discovery `authorization_endpoint` and `token_endpoint`, normally `/authorize` and `/oauth/token` on the tenant. Auth0 hosts both. |
| CallBot protected resource metadata | `GET /.well-known/oauth-protected-resource/mcp` on the MCP listener. Public OAuth discovery document. |
| CallBot MCP | `POST /mcp` on that listener, owner access token required. `initialize`, `tools/list`, `tools/call`, `events/list`, `events/subscribe` and `events/unsubscribe` are RPC methods. |

From the repository root, check the existing acceptance services with `redis-cli -p 6822 ping` and `mongosh --quiet mongodb://127.0.0.1:28152/chief_acceptance --eval 'db.runCommand({ping:1}).ok'`. To restart them after shutdown, run only the command for the stopped service:

```sh
base="$PWD/.data/chief-acceptance"
mongod --bind_ip 127.0.0.1 --port 28152 --dbpath "$base/mongo" --fork --logpath "$base/mongo.log" --pidfilepath "$base/mongo.pid"
redis-server --bind 127.0.0.1 --port 6822 --dir "$base/redis" --maxmemory-policy noeviction --appendonly yes --daemonize yes --pidfile "$base/redis.pid" --logfile "$base/redis.log"
npm run build
DOTENV_CONFIG_PATH=.env.chief-acceptance node --env-file=.env.chief-acceptance dist/server.js
```

Use a fresh shell with no conflicting exported CallBot settings and a single Telegram poller. Local diagnostics listen on loopback port 3035. Only port 3036 serves the MCP router. From a second terminal:

```sh
curl -fsS http://127.0.0.1:3036/.well-known/oauth-protected-resource/mcp
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3036/mcp  # 401
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3036/health/ready # 404
tc="$PWD/.data/chief-acceptance/bin/tunnel-client"
"$tc" init --sample sample_mcp_with_dcr --profile chief-acceptance --tunnel-id "$CONTROL_PLANE_TUNNEL_ID" --mcp-server-url http://127.0.0.1:3036/mcp --health-listen-addr 127.0.0.1:8089
# zsh: enter the restricted runtime key locally with echo disabled
read -rs 'CONTROL_PLANE_API_KEY?Tunnel runtime key: '
export CONTROL_PLANE_API_KEY
"$tc" doctor --profile chief-acceptance --explain
"$tc" run --profile chief-acceptance
```

The HTTP sample configures tunnel metadata probing. Client registration at Auth0 remains static. Keep this terminal running for live discovery. Stop with Ctrl-C and unset the key afterward. A failed initialization, metadata or OAuth probe needs its own diagnosis before calling the tunnel ready. Never point forwarding at 3035, the database ports, or the tunnel admin UI.

## 4. Install and link in the owner account

In **ChatGPT → Plugins → + → Add custom MCP server** (or **Create MCP**), name it **CallBot**, choose **Tunnel**, and select the provisioned tunnel. Select **OAuth** with a predefined client, enter the Auth0 client ID and leave the public client's secret empty. Copy the *exact* redirect URI shown by ChatGPT to the Auth0 application's **Allowed Callback URLs**, then save. Depending on issuer-identification support, ChatGPT supplies a connection-specific URL or its stable redirect URI. A wildcard would weaken this registration. If this UI requires a secret for the public client, record the UI error and pause the link.

Review the warning, create as a private plugin and install it for yourself. Choose **Connect**, sign in at the EU Auth0 tenant as the owner and grant the CallBot scope. Keep confirmation enabled for write actions. Verify the three discovered tools and the webhook event named `callbot.instruction`. Open **Chief** in that same account and workspace and select or mention the installed CallBot plugin. Chief inherits eligible owner connections and their action permissions. Availability in a normal chat alone does not establish availability to Chief. [Private plugin installation](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [Dot app connections](https://learn.chatgpt.com/docs/dots/computers-and-apps)

## 5. Exercise the live path

1. In your private Telegram conversation with the bot, send `/start`. In Chief, ask “Use CallBot send_test_notification with requestId chief-accept-01.” Approve the write. Verify the fixed message appears once, and use `delivery_status` for that ID. Use fresh IDs on subsequent runs.
2. Repeat with `chief-decline-01`. Decline in the approval UI. Check that the receipt remains unknown and that no corresponding message arrives. Record the decline in Chief's activity. If write approval is unavailable, the decline test is blocked.
3. With the verified callback origin set, ask Chief “Monitor the CallBot callbot.instruction event. For each synthetic test instruction, answer it and use return_turn_response with its original requestId. Ask me for any required approvals.” Confirm the monitoring task and verify a live subscription. [OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events)
4. Select `/text` and send “Reply with test lantern seven.” Observe the event acknowledgement, the actual correlated tool call in Chief's activity and the matching Telegram text. Select `/voice`, record “Reply with test lantern eight,” and listen to the actual voice reply. A written fallback fails the spoken-delivery check.
5. On the local acceptance database, inspect timing metadata promptly. Turn receipts expire on the turn deadline (120 seconds in this profile). Replace the ID below with the request ID recorded in Chief. The query projects timing and state only.

```javascript
// mongosh mongodb://127.0.0.1:28152/chief_acceptance
const r = db.dotreceipts.findOne({kind:"turn", id:"<requestId>"},
  {_id:0,transportId:1,state:1,eventStartedAt:1,acknowledgedAt:1,replyAt:1});
if (r) {
  const j = db.voicejobs.findOne({messageId:Number(r.transportId)},
    {_id:0,createdAt:1,state:1,sttMs:1,ttsMs:1,latencyMs:1});
  printjson({receipt:r, job:j});
}
```

Webhook elapsed time is acknowledgedAt minus eventStartedAt, including any retries. Reply time is replyAt minus eventStartedAt. The interval from acknowledgement to reply includes ChatGPT queueing, approvals and transit. Chief's internal compute time is unavailable. The completed job's latencyMs measures local admission through Telegram API acceptance of the last part. Telegram send/record time and device-visible arrival need separate owner observations. A callback 2xx, model answer, Telegram API acceptance and owner playback are four distinct observations. Finally stop monitoring in Chief and stop the tunnel and CallBot; keep the acceptance data for inspection.
