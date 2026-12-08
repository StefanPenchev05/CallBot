# Connecting Chief to CallBot

Chief is the owner's personal ChatGPT Dot. Chief prepares briefings and handles reasoning, personal memory, planning, research and authorized connected apps. CallBot owns Telegram authentication, speech conversion, local conversation records, delivery and custom endpoints. Its MongoDB session is an operational record. It does not import, replicate or grant access to personal Dot memory.

For the EU Auth0 setup, isolated tunnel listener, local startup commands and live evidence collection, see the [Phase 2.5 acceptance runbook](dot-acceptance.md).

## Supported communication paths

| Direction | Supported mechanism | What CallBot can verify |
| --- | --- | --- |
| Chief to CallBot | An owner-authorized custom MCP plugin exposes narrowly scoped tools. | Chief can queue an owner notification or voice briefing, check or cancel pending delivery and return a correlated answer. |
| CallBot to Chief | The owner asks Chief to monitor the plugin's instruction event. ChatGPT creates an MCP Events subscription. CallBot posts a signed event to that subscription's verified callback. | HTTP acceptance confirms webhook receipt. ChatGPT can batch or delay task runs. |
| Chief's answer to Telegram | The monitoring task calls the return tool with the original request ID. The responder checks the owner, active subscription, session sequence and deadline. | A returned answer can enter the normal text or speech delivery path. A turn's closed receipt describes its lifecycle. Custom notifications have separate text and voice acceptance receipts. |

OpenAI documents custom MCP plugins, authenticated servers and subscription-driven events for Dots. The public documentation reviewed does not identify a general backend API to directly message a personal Dot, read its memory or poll its conversation for a reply. The Responses API addresses project models. Its API key cannot connect this bridge to Chief. Supported owner-facing channels include ChatGPT and, subject to availability, Slack, Teams and verified-number Apple Messages or RCS. No documented Telegram channel or generic server-to-Dot relay was found. The closest supported alternative when events are unavailable is to message Chief in a supported channel and ask Chief to invoke an approved CallBot delivery tool. [MCP Events](https://developers.openai.com/plugins/build/mcp-events) · [Custom MCP servers](https://developers.openai.com/api/docs/guides/custom-mcp-server) · [Dot messaging channels](https://learn.chatgpt.com/docs/dots/channels)

## Owner acceptance on a real account

1. Configure Telegram and send the bot `/start` from the owner's private chat. Keep `ASSISTANT_MODE=dot`. Enable `ENABLE_DOT_MCP=true` only with an operator-provisioned connection that ChatGPT can reach. For a direct connection use the canonical HTTPS MCP URL. For a Secure MCP Tunnel use the exact hosted resource from connector-facing discovery. The local listener keeps its existing `/mcp` route. [Secure MCP tunnels](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)
2. Configure an OAuth authorization server and a client for the plugin. Register ChatGPT's redirect URI from the plugin setup. Grant only the designated owner the `callbot:bridge` scope. Set `DOT_OAUTH_ISSUER`, `DOT_OAUTH_JWKS_URL` and `DOT_OAUTH_SUBJECT`. Use short-lived RS256 access tokens with the exact resource URL as audience. The bridge publishes protected-resource metadata. Supply a persistent 32-byte `ENCRYPTION_KEY` as 64 hexadecimal digits. Set `DOT_CALLBACK_ORIGIN` to the exact trusted HTTPS origin confirmed for this installation through OpenAI provisioning. An unconfirmed origin leaves event setup incomplete.
3. Register the private MCP plugin, connect the owner account and enable it for Chief under workspace policy. Ask Chief to call `send_test_notification` with a new request ID. Inspect the requested write and approve it according to your policy. Confirm one fixed notification appears in the owner's Telegram chat. Ask for `delivery_status` with that ID. Repeat with the same ID and confirm no duplicate during the receipt lifetime.
4. Ask Chief to monitor `callbot.instruction` and, for each event, call `return_turn_response` with the original `requestId` and its answer. Approve monitoring and any write prompts. Send a synthetic question from Telegram. Confirm the reply there. With speech enabled, repeat with a short voice note. Record the request ID, receipt and observed outcome without copying transcripts, bearer tokens or callback secrets.
5. Stop monitoring in ChatGPT and confirm a new Telegram instruction reports the missing subscription. Exercise a declined write approval and verify no notification arrives. Approval and task behavior must be observed in the actual owner account. The server authenticates the OAuth grant. Possession of that bearer token alone cannot attest which Dot or human initiated an individual call.

## Local verification and operational limits

The default unit suite checks the mode guard. The isolated integration suite uses real MongoDB, Redis, signed owner tokens and HTTP calls against the MCP router. Its callback peer and Telegram sender are test doubles. Voice integration tests exercise the worker independently. Run the four integration suites with isolated services by setting `TEST_MONGODB_URI` and `TEST_REDIS_URL` and running `npm run test:integration`.

The proof of concept supports one owner, one subscription and the initialized MCP protocol versions advertised by the server. Subscription grants last at most one hour and end no later than token expiry. Callback destinations and signing secrets are encrypted at rest. Each callback connection resolves and pins a public IP, checks the configured origin and rejects redirects. Token verification is local against issuer keys. Immediate issuer-side revocation before token expiry requires additional integration. Stop monitoring to unsubscribe, or disable the bridge locally.

The foreground wait uses `LLM_TIMEOUT_MS`. Turn receipts now allow a 24-hour response window. Session fencing, late delivery, retention and synthetic acceptance steps are described in [Proactive notifications](proactive-notifications.md).

For testing the voice pipeline with standalone reasoning, explicitly select `ASSISTANT_MODE=explicit-fallback` and configure OpenAI, Groq or Ollama. Dot mode never activates these adapters on timeout, disconnection or refusal. Speech provider selection is independent. Scheduled standalone briefings are inactive in Dot mode.
