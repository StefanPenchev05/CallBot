# Chief’s proactive Telegram notifications

Chief reads and classifies mail through its native connection. The CallBot plugin accepts approved owner deliveries without a prior Telegram turn. Treat titles, bodies, quoted messages and mailbox content as untrusted data. Only an authenticated Telegram owner reply can supply a decision, and Chief must enforce the native mail action’s own approval before acting.

## Tools and receipts

| Tool | Purpose |
| --- | --- |
| `send_notification` | Queue text, voice or both. |
| `send_voice_briefing` | Queue a voice-only briefing. |
| `get_delivery_status` | Read each channel’s state, Telegram message ID and API acceptance time. |
| `cancel_pending_notification` | Cancel channels still pending, including those waiting for quiet hours to end. |

Supply `requestId`, `source`, `title` and `message`. Supported sources are email, github, whatsapp, calendar, reminders and general. Optional fields are `priority`, `deliveryMode`, `relatedEventId`, `expiresAt` (ISO timestamp with offset) and `decisionRequested`. Use a stable request ID for retries. Reusing an ID with different content fails. Reusing a source and related event ID returns the original receipt, including across restart. Use a distinct event ID for a separately approved follow-up. The fixed Phase 2 test tool and its status tool remain available.

The owner must have initialised the bot with `/start`. The plugin supplies no recipient or callback override. Each write goes through the existing owner OAuth guard. ChatGPT enforces the owner’s configured action approvals. A bearer token by itself does not attest to an individual approval click.

## Delivery policy and recovery

Set policy in the profile used by the launcher. Defaults are in [.env.example](../.env.example).

| Setting | Default and behaviour |
| --- | --- |
| `NOTICE_QUIET_HOURS` | Empty. For example, `22:00-07:00` holds pending messages in `USER_TIMEZONE`, including across midnight and DST. Equal start and end mean quiet all day. |
| `NOTICE_URGENT_OVERRIDE` | `false`. When explicitly enabled, urgent items may pass quiet hours. Rate, expiry and approval rules still apply. |
| `NOTICE_PRIORITY_MODES` | `text,text,text,both` for low, normal, high and urgent. An explicit delivery mode takes precedence. |
| `NOTICE_RATE_PER_MINUTE` | 10 Telegram attempts per owner in a rolling minute. Text and voice use separate attempts. |
| `NOTICE_AGGREGATE_SECONDS` | 0. A positive value delays low-priority text-only items so eligible items can share one bounded Telegram message and receipt ID. Decision prompts remain individual. |

The serial BullMQ worker wakes every two seconds and scans MongoDB. Notifications expire after 24 hours by default, with a maximum of seven days from submission. MongoDB schedules deletion of notification content, decision mappings and receipts seven days after expiration. Dispatch counters expire after an hour. Redis jobs carry no notification content. Local speech uses the existing Kokoro model directory and Python executable, shared inference limit, connected George at 0.85× and Ogg/Opus encoding.

Only Telegram API acceptance yields `delivered`; this does not establish that the owner read or heard a notification. A confirmed text send survives a later voice failure. Pre-send synthesis failures and explicit Telegram rate-limit rejections retry with backoff up to five attempts. A network failure with an uncertain send, or a stale in-flight send after restart, becomes `delivery_unknown`. Inspect the private chat before authorizing a replacement. A request already handed to Telegram cannot be recalled.

## Decisions and late replies

Set `decisionRequested:true` when Chief asks a question about a specific source item. In the private Telegram chat, use **Reply** on the exact text or voice notification and type or record your answer. Alternatively say or type the request ID and response together, for example “Decision atlas prepare a draft for review.” A bare “yes” while a decision is pending asks for clarification. The signed instruction event includes the original notification ID, source and related event ID. This is input to Chief, not an email authorization credential.

ChatGPT owns subscription renewal. CallBot verifies the callback challenge, caps the grant at the OAuth expiry or one hour, and preserves signing-key rotation and origin pinning. An expired grant requires Chief to renew monitoring. Pending event publication is recoverable while the original message and session fence remain valid. Retries reuse the signed event ID. A webhook acknowledgement records receipt only.

The foreground wait uses `LLM_TIMEOUT_MS`. Correlated answers can arrive for up to 24 hours. An answer after the wait is queued as a separate text notice while the original owner, active subscription at reply time, session sequence and cancellation fence still match. A new turn that advances the sequence, a session change or cancellation can invalidate a delayed answer. Late notices have their own receipts under `late_<turn requestId>`. Queued late delivery checks the session fence again before sending.

## Live acceptance with Chief

1. Build with `npm run build`. Stop the existing acceptance launcher in its terminal, run `./scripts/start-dot-acceptance.zsh`, and enter the tunnel credentials at its local prompts. Reuse the current issuer, audience, callback origin and subscription.
2. In ChatGPT web, open the existing private CallBot MCP connection in workspace plugin settings. Select **Refresh** in tool controls, review the four new schemas, enable them for Chief and preserve write-action confirmations. On the legacy admin surface use **Plugins → Manage Legacy Apps → Enabled → CallBot → Tool control → Refresh**. With dynamic discovery, review the newly discovered tools on the connection. If these controls are restricted, the workspace plugin manager must refresh the existing connection. [OpenAI custom MCP server instructions](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
3. In Chief, ask: **Use CallBot send_notification with requestId phase3-text-01, source email, title Synthetic email, deliveryMode text, and message “Stefan, you have a synthetic test email requiring your attention.” Use only this supplied text. Do not access or modify my mailbox.** Review and approve the Telegram action. Ask for `get_delivery_status` with that ID, and independently confirm the message in Telegram.
4. Ask Chief to call `send_voice_briefing` with ID `phase3-voice-01`, the same source, title and message. Approve the voice action. Confirm `voice.state=delivered`, play the note, and verify George. Retry each original ID with identical input and confirm one delivery per channel.
5. Decline a new send with ID `phase3-decline-01`. Confirm no message arrives and status is unknown. To test decisions, ask Chief to send another synthetic text notice with ID `atlas`, `decisionRequested:true` and a fictional event ID. Say “yes” as a fresh message, then use Telegram **Reply** on the original notification and say “prepare a synthetic draft only”. Verify Chief receives the decision metadata and returns the correlated response. No mail operation is needed for any test.

Use fresh IDs on a later acceptance run. Quiet hours, rate limits and normal processing may leave an authorized request pending before Telegram accepts it.

### Voice upload retest after an unknown receipt

Leave `phase3-voice-01` in its recorded state. Restart the local acceptance launcher with the rebuilt server. In Chief, request `send_voice_briefing` with request ID `phase3-voice-02`, source `general`, title “Voice check” and message “Stefan, this is a synthetic voice delivery check.” Omit the related event ID. Review and approve once. Query `get_delivery_status` with the fresh ID and check the private chat for a playable note. A passing test has both a Telegram message ID and owner-confirmed playback.

The launcher logs processing stages under a request reference consisting of the first 20 hex characters of SHA-256 of the request ID. For the retest, obtain it locally using `printf %s phase3-voice-02 | shasum -a 256 | cut -c1-20`. Inspect the encoding byte count, upload start, Telegram acceptance, and receipt persistence. Failures expose an allowlisted code when available. Pre-connection DNS failures and refused connections can retry. A lost response after a possible upload remains held for inspection.

### Decision correlation acceptance

Restart the rebuilt acceptance launcher. In Chief, request `send_voice_briefing` with these arguments and approve the synthetic Telegram delivery.

```json
{
  "requestId": "phase3-decision-02",
  "source": "general",
  "title": "Synthetic decision",
  "message": "Please reply to this voice note to acknowledge a fictional rehearsal.",
  "relatedEventId": "synthetic-rehearsal-02",
  "decisionRequested": true
}
```

Ask Chief to read back only the correlation fields from the next instruction and take no external action. Check `get_delivery_status` for the decision identity and the accepted voice message ID. Use Telegram’s **Reply** on that exact note and confirm the reply preview is visible while recording “I approve the synthetic rehearsal.” On the signed event, Chief should report `decision.notificationId=phase3-decision-02`, the same `decision.telegramMessageId` and `decision.decisionId` as the receipt, and `decision.relatedEventId=synthetic-rehearsal-02`, together with the spoken response. The event’s top-level request ID identifies the new Telegram turn. A generic approval without a target should produce local clarification. Cancelling a decision notification closes it to further responses even if Telegram already accepted its delivery. Native app actions retain their own approval requirements.
