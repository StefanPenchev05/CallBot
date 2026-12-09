# Chief (CallBot)

Chief is your personal ChatGPT Dot. CallBot connects Telegram, speech processing, operational storage and delivery jobs to Chief. Dot owns personal context, reasoning and connected-app decisions. The default configuration runs with the Dot bridge disconnected until the owner sets up the private plugin. [Dot setup and feasibility results](docs/dot.md)

## Two-way voice

Chief can receive Telegram voice notes and audio files and answer with speech in the same persistent session as text. Conversation speech is opt-in. The setup guide covers local Whisper.cpp and Piper, Groq transcription, Edge and OpenAI speech, reply modes, interruption and recovery. [Voice setup and acceptance tests](docs/voice.md)

## Quick start

Requires Node.js 22.13+ (Node 24 also works), npm, and Docker Compose. No external credentials are needed for unit tests. Running Telegram requires a bot token and an owner ID. Answering through Chief additionally requires an authorized Dot subscription.

```bash
cd /Users/stefanpenchev/Documents/CallBot
npm ci
test -e .env || (umask 077; cp .env.example .env)
# Fill TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_ID and follow docs/dot.md to connect Chief.
docker compose up -d --wait
npm run smoke
npm run dev
```

MongoDB is on `127.0.0.1:27018`, Redis on `127.0.0.1:6380`. These development services bind only to loopback and use persistent named volumes. Override `MONGO_PORT` / `REDIS_PORT` if needed, and update the application URIs accordingly. MongoDB needs sufficient free disk space to create indexes; a passing ping alone does not establish that writes can succeed.

Send `/start` to the bot in a **private chat**, then follow the Dot acceptance steps in the guide above. For an explicit standalone adapter demo, set `ASSISTANT_MODE=explicit-fallback` and configure its credentials. Set `ENABLE_MOCK_EVENTS=true` for an initial demo before connecting sources. It inserts one stable, explicitly synthetic event into MongoDB; repeated restarts do not create more demo events. Demo mode uses your configured reasoning provider and Telegram; it does not mock them or establish that their credentials work. Disable the flag when ready for real data.

```bash
npm run build
npm run test
npm run typecheck
npm run lint
npm run format:check
npm start
```

## Development preflight and first real delivery

For the standalone provider preflight, select `ASSISTANT_MODE=explicit-fallback` and start with Telegram and OpenAI: leave `ENABLE_GMAIL=false`, `ENABLE_GITHUB=false`, `ENABLE_VOICE_BRIEFINGS=false`, and `MONITORED_APPLICATIONS=[]`. No Google credentials, GitHub token, encryption key or TTS configuration is required in this mode. MongoDB and Redis are still mandatory local dependencies.

Run from the repository directory:

```bash
npm run smoke
# Or, explicitly omit all real-provider requests:
npm run smoke -- --local-only
```

The smoke command checks the Node version, installed runtime dependencies, and the same environment schema as startup. It then checks MongoDB connectivity **and a temporary write/read/unique-index operation**, Redis connectivity/write/read/Lua access, Telegram `getMe` and the configured polling/webhook mode, and the selected reasoning model through the production structured-briefing adapter using synthetic input. The reasoning check calls your configured provider (with at most one structured-output retry). It does not use real mail, repositories, conversation history or application events.

Results are `PASS`, `FAIL`, or `SKIP`, with nonzero exit status for failures. Configuration failures name fields without printing values. Provider/network errors are reduced to fixed messages and safe HTTP status guidance; raw errors, credentials, connection URLs, response bodies and prompts are not printed. MongoDB uses a unique temporary collection and removes only that collection; Redis uses a unique expiring key and removes only that key. Neither application data nor Docker resources are deleted. Run the smoke test with credentials permitted to create/drop its own diagnostic collection and create an index.

`--local-only` still validates configuration syntax, but skips all Telegram and reasoning-provider calls and explicitly leaves them unverified. The normal smoke test does **not** send Telegram messages, poll/consume updates, register/delete webhooks, or contact optional Gmail/GitHub integrations. If it finds an existing webhook in polling mode, it reports the conflict without changing it. Stop the other deployment or intentionally choose the correct mode before continuing. It checks whether the owner ID accidentally equals the bot ID, but cannot establish that a configured numeric ID belongs to you. TTS and conversational function calls are outside the connectivity check.

After smoke checks pass, complete this manual check:

1. Set `ENABLE_MOCK_EVENTS=true` for the first demonstration and run `npm run dev`. Use only one polling instance for this bot token.
2. In **your private chat** with the bot, send `/start` and wait for the help response. This proves that the real provider delivered your update and that your configured owner ID was accepted. Unauthorized users/groups are silently ignored.
3. Send `/status`. Gmail/GitHub should show disabled; no configured health targets means unknown health.
4. Send `/brief`, wait for the queue acknowledgement, then verify that the generated text report actually appears in Telegram. The initial demo report should identify its event as synthetic.
5. Check `/health/ready` locally and, if needed, inspect only delivery status fields (no private report content):

```bash
curl --fail http://localhost:3000/health/ready
docker compose exec mongo mongosh callbot --quiet --eval 'printjson(db.briefings.find({}, {generationStatus:1,deliveryStatus:1,audioStatus:1,completedAt:1}).sort({createdAt:-1}).limit(1).toArray())'
docker compose exec mongo mongosh callbot --quiet --eval 'printjson(db.deliveries.find({}, {channel:1,status:1,attempts:1,lastError:1}).sort({createdAt:-1}).limit(5).toArray())'
```

Confirm that the timestamps belong to **this request**. A queued job, successful `getMe`, or a mock transport test is not proof of real message delivery. Enable voice/Gmail/GitHub only after the baseline text workflow works, then test each independently. Turning off demo seeding does not delete an already persisted demo event.

### Docker disk-space diagnosis and safe recovery

On this workstation, inspection on 2026-11-16 found Docker's roughly 59 GiB Linux filesystem at 100%, with about **209 MiB available** at `/data/db`. MongoDB 8 reported an index-build minimum of **500 MiB**, and the actual index operation failed with `available disk space ... is less than required minimum ...`. The macOS host still had roughly 17 GiB free. This is a full Docker VM filesystem, not a missing credential or unavailable MongoDB process: the container's ping health check still passed.

Docker reported approximately **14.16 GB of reclaimable build cache** and **21.87 GB of reclaimable images**. Those totals do not guarantee that every item is safe or eligible for deletion. No Docker cleanup was performed. Inspect first:

```bash
docker system df
docker compose up -d --wait
docker compose exec mongo df -h /data/db
docker compose exec mongo mongosh --quiet --eval 'printjson(db.adminCommand({getParameter:1,indexBuildMinAvailableDiskSpaceMB:1}))'
```

The first cleanup candidate is old, regenerable build cache. **Manually review and approve the CLI prompt** before running this cleanup; it can make later builds slower while layers rebuild:

```bash
docker builder prune --filter "until=168h"
docker system df
docker compose exec mongo df -h /data/db
npm run smoke -- --local-only
```

This targets build cache, not named database volumes. See the [official builder-prune options](https://docs.docker.com/reference/cli/docker/builder/prune/). If necessary, review dangling images separately with `docker image ls --filter dangling=true`, then consider `docker image prune --filter "until=168h"` interactively. Do not assume that all unreferenced images or stopped containers are disposable; they may contain work you need.

Do not run volume pruning, `docker compose down -v`, broad system pruning, or Docker's “Clean/Purge data”/factory reset as a routine fix. Those can remove valuable state. Keep the MongoDB disk guard enabled rather than lowering it to hide the problem. Docker Desktop's disk allocation can also be increased through [Settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/), subject to host free space; aim for several GiB of headroom, not merely crossing 500 MiB.

On 2026-11-18, Docker had **zero available bytes** and MongoDB exited with `No space left on device`. Redis ping alone is not sufficient on a full disk either. No Docker data was deleted. Use the cleanup procedure above or the installed native services below.

For local development while Docker storage is full, existing native MongoDB and Redis installations can run on isolated host directories/ports without touching Docker volumes. Run each service in its own terminal:

```bash
# Terminal 1: MongoDB
cd /Users/stefanpenchev/Documents/CallBot
mkdir -p .data/local-mongo
mongod --dbpath "$PWD/.data/local-mongo" --bind_ip 127.0.0.1 --port 27019
```

```bash
# Terminal 2: Redis
cd /Users/stefanpenchev/Documents/CallBot
mkdir -p .data/local-redis
redis-server --bind 127.0.0.1 --port 6381 --dir "$PWD/.data/local-redis" --appendonly yes --maxmemory-policy noeviction
```

```bash
# Terminal 3: application
cd /Users/stefanpenchev/Documents/CallBot
npm ci
# Edit .env locally: keep existing Telegram settings and add OPENAI_API_KEY/OPENAI_MODEL.
# Set MONGODB_URI=mongodb://127.0.0.1:27019/callbot
# Set REDIS_URL=redis://127.0.0.1:6381
open -e .env
npm run smoke
npm run build
npm start
```

These directories persist the native services' state. They do not migrate existing Docker data or repair Docker storage. Stop foreground services with Ctrl-C. Keep MongoDB, Redis and CallBot running, and keep the Mac awake for scheduled reports. Shutdown/sleep delays execution; this local MVP does not wake the computer.

If commands stall while reading files, check `ls -lO src/events/event.types.ts`. A `dataless` flag indicates an offloaded macOS file. In Finder, download/keep the CallBot folder locally, or place the checkout outside an optimized cloud-synced Documents folder. On this workstation, offloaded source/dependency files delayed initial checks; dependencies were restored with `npm ci`. Fresh-install validation also repaired three missing MongoDB optional peer-dependency entries in the lockfile; existing package versions were retained.

## Telegram setup

1. Open the official [@BotFather](https://t.me/BotFather), use `/newbot`, and put its token in `TELEGRAM_BOT_TOKEN`.
2. Obtain your numeric personal user ID. One way without using another bot is to send the new bot a message, then inspect its official `getUpdates` response **locally**, before CallBot starts polling. The `message.from.id` value is the owner ID; never paste the token or response into a public tool. The Telegram [Bot API](https://core.telegram.org/bots/api#getupdates) documents this method.
3. Set `TELEGRAM_OWNER_ID` to that positive numeric ID. Send `/start` after starting CallBot. Scheduled delivery is gated on this initialization because a bot cannot initiate a private conversation.
4. Development and the private Ubuntu production profile use long polling. Run only one polling instance per bot token.

Commands:

| Command          | Behavior                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------- |
| `/start`         | Save owner preferences and initialize the private chat                                   |
| `/new`           | Close the active session and immediately open a fresh one |
| `/end`           | Close the active session |
| `/session`       | Show the active session ID and start time |
| `/help`          | Explain available commands                                                               |
| `/status`        | Show source availability, synchronization timestamps, health and next scheduled briefing |
| `/brief`         | Ask Chief for a briefing, or queue a standalone briefing in explicit fallback mode                    |
| `/connect_gmail` | Issue a one-time Gmail authorization link when Gmail is enabled                          |

Ordinary text goes to the conversational assistant. Examples: “What failed in my repositories?”, “Which emails are unread?”, “What is the latest deployment status?” Unauthorized users and group chats are rejected before AI or integrations are invoked. Tools independently enforce the same authorization.

## Reasoning and session memory

The following adapters and their tool and summary settings apply when the operator selects `ASSISTANT_MODE=explicit-fallback`. In Dot mode, the Responses API and local tool loop stay inactive.

| Reasoning provider | Required settings | Model selection |
| --- | --- | --- |
| OpenAI (fallback adapter default) | `OPENAI_API_KEY`, `OPENAI_MODEL` | Select a Responses model with function calling and strict JSON schemas, such as `gpt-4.1-mini`. Custom deployment IDs negotiate features on the request. |
| Groq | `LLM_PROVIDER=groq`, `GROQ_API_KEY`, `GROQ_MODEL` | `openai/gpt-oss-20b` and `openai/gpt-oss-120b` support both Phase 1 workloads. The adapter checks model-specific tool and strict-schema support. |
| Ollama | `LLM_PROVIDER=local`, `LOCAL_LLM_MODEL` | Install a local tool-capable chat model, for example with `ollama pull qwen3:8b`. Set `LOCAL_LLM_BASE_URL` to your own Ollama server (default `http://localhost:11434`). Chief checks `/api/show` before sending messages to `/api/chat`. |

Configure one reasoning destination. Requests stay on that provider when it fails. OpenAI speech remains optional with every reasoning provider. Review the current [Groq supported models](https://console.groq.com/docs/structured-outputs) and [Ollama chat API](https://docs.ollama.com/api/chat) when selecting a model.

`LLM_TIMEOUT_MS` bounds one assistant turn (default 90000) and individual provider requests. `LLM_MAX_TOOL_ROUNDS` allows four tool rounds by default, with at most two calls per round and a final text response. `LLM_MAX_OUTPUT_TOKENS` defaults to 2000 for chat and `LLM_BRIEFING_OUTPUT_TOKENS` to 6000 for structured reports.

Chief stores one active Telegram conversation per owner, with ordered messages in a separate collection. Conversations stay active until closed. Each turn reads a bounded recent window and can advance the rolling summary by one bounded batch. A failed summary keeps the previous checkpoint. `MEMORY_CONTEXT_CHARS` (default 32000) budgets dynamic message content, including tool results. System instructions, model-specific protocol overhead, tool definitions and opaque reasoning state are additional. Token usage varies by model and language.

**Upgrading an existing installation.** Stop the previous process and back up MongoDB. Start Chief against the same MongoDB and Redis databases using the same owner ID and queue prefix. Startup initializes the collections and indexes. Send `/session` in the owner's private chat to import the legacy history. The first chat message, `/new` or `/end` also triggers the import. Each old array position has a stable import key, so an interrupted copy can resume. Chief records completion on the preference document and preserves the original array. Imported timestamps reflect import time because the old array lacked timestamps.

Original messages persist by default. A positive `MESSAGE_RETENTION_DAYS` sets a MongoDB TTL expiry on newly inserted or imported messages. Changes apply prospectively. Summaries, session metadata and the preserved legacy array have independent lifetimes and remain after message expiry. Expired messages also lose their transport deduplication keys.

Closing or replacing a session keeps its records. MongoDB removes eligible messages asynchronously. The TTL does not erase backups, briefings, or copies already sent to Telegram or the selected provider. In webhook mode BullMQ holds incoming updates in Redis while processing or retrying them. Successful handling replaces the payload with the update ID. Failed jobs can retain their payload under the queue’s age and count limits. Use separate databases when changing owners because briefings and integration state belong to the installation.

**Manual recovery check.** Send `/start`, then ask Chief to remember a synthetic project name. Record the ID from `/session`, restart the backend, and check the same ID and a follow-up answer. Send `/new` and confirm a different ID. Send `/end` followed by `/session` and confirm closure. Ask another question to start a new session. Use `/brief` to exercise the configured provider's structured-output path.

## OpenAI and voice setup

Create an API key in your OpenAI project and configure `OPENAI_API_KEY`. Choose `OPENAI_MODEL` with support for the [Responses API](https://developers.openai.com/api/reference/responses/overview), [structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs), and [function calling](https://developers.openai.com/api/docs/guides/function-calling). There is no hardcoded model default. API usage is billed to your OpenAI project.

For voice, set all of:

```dotenv
ENABLE_VOICE_BRIEFINGS=true
OPENAI_TTS_MODEL=<your speech model>
OPENAI_TTS_VOICE=<a voice supported by that model>
```

The [speech adapter](https://developers.openai.com/api/docs/guides/text-to-speech) requests actual MP3 bytes, validates their encoding signature, and sends them using Telegram `sendVoice`, which [supports MP3](https://core.telegram.org/bots/api#sendvoice). No transcoder is required. The voice caption discloses that it is AI-generated. Text is delivered first. Voice failure is recorded and does not undo text acknowledgement or trigger a duplicate written report.

## Gmail OAuth setup

1. Create a Google Cloud project and enable the Gmail API.
2. Configure the OAuth consent screen. For a personal testing application, add your Gmail account as a test user.
3. Create a **Web application** OAuth client. Register the exact callback URL, e.g. `http://localhost:3000/oauth/google/callback` locally or `https://callbot.example.com/oauth/google/callback` in production.
4. Set `ENABLE_GMAIL=true`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and `GMAIL_ACCOUNT_EMAIL`. Only this configured mailbox may be connected.
5. Generate `ENCRYPTION_KEY` with `openssl rand -hex 32` and keep it in your secret store/environment. Back it up separately from MongoDB; losing it requires reconnecting Gmail. Do not change it without reauthorizing or implementing a key migration.
6. Send `/connect_gmail` in the owner-only Telegram chat and open the generated link. Authorize the configured account. The link expires after ten minutes and can be used only once.
7. Wait for the next synchronization (five minutes by default); `/status` reports success only after all fetched changes are persisted.

Uses only `https://www.googleapis.com/auth/gmail.readonly`. OAuth state is random, hashed in Redis keys, single-use and bound to the owner; PKCE protects code exchange. Refresh tokens are encrypted with AES-256-GCM before storage, excluded from ordinary database projections, and used by the official Google auth library to refresh access tokens in memory. Tokens never enter prompts or logs. No mail is modified.

Initial/recovery sync covers `GMAIL_INITIAL_LOOKBACK_DAYS` (default seven days), up to 20 pages of 100 messages. The baseline history ID is captured **before** the full listing so concurrent arrivals are picked up next time. Incremental sync follows all history pages up to the same safety cap and updates unread/deleted flags separately from new-message ingestion. A history HTTP 404 triggers bounded full-sync recovery, as described by [Google's sync guide](https://developers.google.com/workspace/gmail/api/guides/sync). Pagination overflow fails visibly and does not advance the cursor; a very large mailbox needs larger bounds or a resumable backfill extension. Messages outside the recovery lookback are not recovered after a long outage.

An event's `reportedAt` means it was included in delivered text. It does not mean read in Gmail. Tools obtain current unread state live. Persistent mail content is limited to subject, sender, snippet and identifiers. Thread tools return at most 20 message snippets and headers, not attachments or full bodies. OAuth apps in Google's testing state can require periodic reauthorization; external distribution and restricted Gmail scopes may require Google's verification process. See [Google's OAuth setup](https://developers.google.com/identity/protocols/oauth2/web-server).

## GitHub setup

1. Create a fine-grained personal access token restricted to the repositories you need. Grant read access for **Issues, Pull requests, Actions, Deployments**, and required repository metadata.
2. Set `ENABLE_GITHUB=true`, `GITHUB_TOKEN`, and `GITHUB_REPOSITORIES=owner/repo,owner/another`.
3. For each allowed repository, create a webhook with JSON content type and URL `https://callbot.example.com/webhooks/github`.
4. Set the same random secret in GitHub and `GITHUB_WEBHOOK_SECRET`. Select Issues, Issue comments, Pull requests, Workflow runs, Deployments, and Deployment statuses.

Webhook bodies are validated using [GitHub's SHA-256 signature protocol](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries) before JSON parsing. Only allowlisted repositories are accepted. Delivery IDs have a unique receipt index; receipts are recorded after event ingestion. Resource version keys also deduplicate reconciliation against webhook ingestion.

Every five minutes the API reconciles changed issues/PRs and comments since the last successful sync, with a one-minute overlap. It also checks completed workflows created in the last seven days and the latest 20 deployments plus each deployment's latest status. These last two are bounded snapshots, not exhaustive historic replay: webhooks capture intermediate deployment statuses and older workflow reruns. List pagination is capped at ten pages; overflow leaves sync in error rather than claiming completeness. All repositories must finish before the aggregate successful-sync timestamp advances. API-only use works without a webhook secret; the webhook route is then absent.

## HTTP application monitoring

Set `MONITORED_APPLICATIONS` to a JSON array (single-line JSON in `.env`):

```json
[
  {
    "id": "api",
    "name": "Personal API",
    "url": "https://api.example.com/health",
    "timeoutMs": 5000,
    "expectedStatus": 200,
    "enabled": true,
    "allowPrivateNetwork": false
  }
]
```

Checks run every `MONITOR_INTERVAL_SECONDS` (60 by default). Observations include HTTP status, elapsed milliseconds, consecutive failures, latest check time and latest successful check. Initial health is **unknown**. Each incident produces one failure event, one escalation at the third consecutive failure, and one recovery event. It does not generate a new notification for every failed poll. Events enter the next briefing; v1 does not send immediate incident alerts.

Requests are restricted to these configured URLs. All resolved IP addresses must be public unless that specific trusted target has `allowPrivateNetwork=true`. Connections are pinned to a validated DNS result; redirects are never followed. URL credentials and non-HTTP schemes are rejected. Explicit private-network permission is intended only for infrastructure you control. Health response bodies are discarded. Never-checked or stale targets are reported as unknown, even when the previous observation was healthy. A durable per-target outbox preserves transitions across an event-write failure.

## First automatic briefing and scheduler inspection

The standalone schedule described here produces briefings only in explicit fallback mode. `BRIEFING_INTERVAL_HOURS=8` is its default. The backend registers the scheduler on startup and Redis persists it. `/start` is required once to authorize the destination; it does not create a separate scheduler. `/status` shows the next scheduled time in `USER_TIMEZONE`, the interval and whether the queue is paused. You can also inspect it locally:

```bash
npm run schedule -- --status
```

To verify the **scheduled job itself** immediately, without waiting eight hours:

1. Complete configuration, run `npm run smoke`, and start CallBot. For a first demonstration, set `ENABLE_MOCK_EVENTS=true` before startup; its event is explicitly synthetic.
2. Open [@StefanBriefingBot](https://t.me/StefanBriefingBot) in your private Telegram chat. Send `/start`, wait for its reply, then `/help` and `/status`.
3. In a second application terminal, from the repository directory with the same `.env`, run:

   ```bash
   npm run schedule -- --run-now
   ```

4. Wait for the actual Telegram report. The command promotes the existing BullMQ scheduler-produced job; it does not create a `/brief` job or change the eight-hour repeat setting. It consumes that pending occurrence early, so inspect `/status` afterward for the next regular time. Run it once per deliberate check. This command is refused in production mode and before the owner has sent `/start`. It uses OpenAI and sends to the configured owner; a queued message alone does not prove delivery.
5. Check the backend logs for `Background job started`, `Delivery attempt started`, `Delivery confirmed`, and `Background job completed`. These logs contain IDs/statuses, not message text or credentials. Database delivery records retain attempts and provider message IDs. Use the status-only database queries above, with the native database URI if using native MongoDB.
6. With `ENABLE_VOICE_BRIEFINGS=true` plus valid speech model/voice settings, restart CallBot and trigger another deliberate check. Verify both text and the AI-labelled voice message. A voice failure is recorded separately; text is not resent.
7. Restart CallBot using the same MongoDB/Redis data and `QUEUE_PREFIX`. `/status` should show one continuing schedule. Another deliberate test should not classify delivered events as new. Historical context and source availability may still be described.
8. Leave the backend and databases running for the next regular eight-hour occurrence. Confirm the actual incoming message; the automated test suite validates the configured interval and execution path, not an eight-hour wall-clock soak.

Source synchronization runs independently every five minutes by default, so wait until `/status` shows a completed sync before expecting new Gmail/GitHub events in the report. Monitoring events appear after the configured check interval. A failed sync is explicitly reported even when an earlier successful sync was recent.

## Architecture and delivery policy

A modular monolith runs Express, Telegraf and BullMQ workers in one process:

| Module                                      | Responsibility                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| `src/config`, `src/app.ts`, `src/server.ts` | Validated environment, connections, routes, composition and shutdown              |
| `src/bot`                                   | Owner authorization, commands and conversational routing                          |
| `src/models`, `src/events`                  | MongoDB schemas, indexes, durable events and demo provider                        |
| `src/integrations`                          | Gmail OAuth/history, GitHub webhooks/API, HTTP monitoring and source status       |
| `src/ai`                                    | Provider adapters, structured briefings, TTS, read-only tools |
| `src/scheduling`                            | Stable schedulers, serial workers, persistent briefing lifecycle                  |
| `src/delivery`                              | Provider interface, Telegram adapter, per-channel/per-part delivery ledger        |
| `tests`                                     | Mocked API tests and opt-in actual MongoDB/Redis integration tests                |

`Integration`, `Event`, `Briefing`, `Delivery` and `Preference` are persistent Mongoose models. `WebhookReceipt` is an additional deduplication record. Database dates are UTC; briefing dates are rendered in `USER_TIMEZONE` (default `Europe/Luxembourg`). The phone-call interface is separate; no native Telegram calls or real telephony provider is implemented.

The default schedule uses BullMQ's fixed **eight elapsed hours** `every` strategy. It is not “08:00, 16:00 and midnight local time”; DST/timezone changes do not change the elapsed interval. BullMQ creates an initial run when a new scheduler is registered. Until `/start` that run is skipped. Stable scheduler IDs survive restarts without adding another schedule. Busy queues/outages can delay runs, and missed intervals are not individually replayed. All unreported events remain eligible after recovery. See [BullMQ scheduler behavior](https://docs.bullmq.io/guide/job-schedulers/repeat-options).

Manual and scheduled briefings share a queue with global concurrency one. Each job gets three attempts with exponential backoff. Before starting a new report, the worker resumes the oldest incomplete briefing, even when its previous queue attempts were exhausted. New arrivals wait for a later report. This preserves snapshot and delivery identity rather than generating a different report midway through a retry.

Event selection takes the oldest 100 unreported events detected by the window end, including backlog older than the preceding interval. The window start expands to cover carryover events. Remaining events wait for the next run. A frozen snapshot records selected IDs and source synchronization status. AI output is checked against a strict Zod schema, rejects invented/wrong-source IDs, and must reference every selected event. Invalid output is retried once. All external content is explicitly treated as untrusted data. Source/health observations are also rendered deterministically in the text report so failed, disabled or stale sources are never silently represented as no updates. The model still generates prose; schema/reference checks cannot mathematically prove every sentence's factual accuracy.

A completed text report is the **acknowledgement boundary**. Each Telegram-sized text part has its own durable delivery record and attempt log. Failed generation or delivery does not acknowledge events. Retries reuse generated text and skip confirmed parts. Once all text parts are confirmed, events are acknowledged idempotently; then optional voice is attempted. Eligible synthesis failures get a bounded independent retry. Failed synthesis and unconfirmed audio delivery have distinct terminal states. Confirmed text remains acknowledged.

There is an unavoidable at-least-once delivery gap: Telegram can accept a message and the process can crash before MongoDB records the returned message ID. Telegram offers no application idempotency key for `sendMessage`/`sendVoice`; retrying an unconfirmed attempt may duplicate that part. BullMQ locks/global concurrency prevent normal overlap but cannot provide exactly-once external delivery after lock loss, network partitions or process stalls. Prefer a single application replica for v1. Confirmed parts are never intentionally resent.

Unreported events do not expire. Acknowledged events expire `EVENT_RETENTION_DAYS` after delivery; webhook receipts expire after 90 days. Briefing and delivery records remain for audit/recovery, and original conversation messages follow the message retention setting below. Backups must cover MongoDB, Redis persistence, and encryption secrets. Retention of raw event keys/receipts is finite, so very old replayed deliveries can be treated as new after their deduplication records expire. Persistent reports contain private source text; protect database access/backups. No raw SDK errors, email bodies, authorization headers, OAuth codes, or tokens are logged.

## Conversational tools

Only these functions are registered:

- `get_recent_emails`
- `get_email_thread`
- `get_github_issues`
- `get_github_issue`
- `get_application_status`
- `get_recent_deployments`

Each has strict Zod input validation, its own owner/private-chat check, configured resource restrictions, bounded results and sanitized failures. Tool names cannot map to arbitrary functions or URLs. There are no write, shell, restart or delete tools. The selected provider processes conversation context and bounded tool results. The OpenAI adapter sets `store: false` and keeps encrypted reasoning items in memory only for the current tool exchange.

## Production

Use `npm ci && npm run build && npm start`, or build the provided multistage, non-root Dockerfile:

```bash
docker build -t callbot:local .
docker run --rm --env-file .env -p 127.0.0.1:3000:3000 callbot:local
```

When running inside Docker, `127.0.0.1` refers to the app container. Use reachable production database URLs, or join the Compose network with `--network callbot_default` and set `MONGODB_URI=mongodb://mongo:27017/callbot` and `REDIS_URL=redis://redis:6379`. The supplied Compose databases are for local development; production databases need authentication, access controls, persistence, backups and Redis `noeviction`.

For outbound-only production, explicitly set `NODE_ENV=production` and `TELEGRAM_MODE=polling`. Keep one active instance, durable Redis and a private loopback listener. See [production fencing, migration and rollback](docs/oracle-production.md#telegram-polling-operations).

For optional webhook transport, set `NODE_ENV=production`, `TELEGRAM_MODE=webhook`, `TELEGRAM_WEBHOOK_URL=https://callbot.example.com/webhooks/telegram`, and a random `TELEGRAM_WEBHOOK_SECRET` of 32–256 letters/digits/underscores/hyphens. Terminate HTTPS at a reverse proxy and forward the secret-token header. The application registers the webhook at startup. Valid updates are durably enqueued before HTTP acknowledgement, then processed by a serial Telegram worker. Update IDs suppress duplicate deliveries while retained; successful jobs discard the private update payload and retain only its ID. Failed queue jobs may retain their payload for up to 30 days (subject to the queue count cap). Never log request bodies, query strings or authorization headers at the proxy; the Gmail callback contains a short-lived OAuth code. Apply request-rate limits at the reverse proxy. Keep the webhook URL path exactly as documented.

`GET /health/live` checks the process. `GET /health/ready` checks MongoDB, Redis and Telegram initialization; mandatory dependency failure returns 503. Public responses contain no source names, accounts or diagnostic details. Optional source failures are shown privately with `/status` and stored in integration records. SIGINT/SIGTERM stop accepting requests, close workers/queues, and disconnect dependencies; a 25-second deadline bounds shutdown. In-progress jobs recover through BullMQ and the delivery ledger. Fatal polling startup failures exit nonzero so a process supervisor can detect them.

Never commit `.env`, generated audio, tokens or database files. `.gitignore` and `.dockerignore` exclude them. Startup validates enabled features without requiring disabled integrations' credentials.

## Tests and verification

```bash
npm run build
npm run test              # unit/HTTP tests; no credentials or database required
npm run typecheck
npm run lint
npm run format:check

docker compose up -d --wait
npm run test:integration # isolated callbot_test database, real Redis jobs
```

Integration tests delete only records in the dedicated test database and require its name to end in `_test`. They never flush Redis; temporary queues use unique names or prefixes. The process-level suite launches the real server with only mandatory synthetic credentials, intercepts provider transports to a loopback fixture, and drives unauthorized/group rejection plus `/start` → `/brief` → database-acknowledged Telegram delivery. Its MongoDB databases and queue prefixes are unique to each test and cleaned up afterward. You can supply `TEST_MONGODB_URI` and `TEST_REDIS_URL` for isolated services, e.g. a native MongoDB on another port:

```bash
TEST_MONGODB_URI=mongodb://127.0.0.1:27019/callbot_test TEST_REDIS_URL=redis://127.0.0.1:6381 npm run test:integration
```

`QUEUE_PREFIX` defaults to `bull`, preserving existing Redis job keys. Only change it for an intentionally isolated instance (the startup tests do this); changing it on an existing installation disconnects that instance from its previous queued work.

A narrow npm override pins the lint toolchain's transitive `minimatch` dependency to a patched release; runtime dependencies do not depend on this override.

Coverage includes owner authorization, disabled integrations, readiness, Telegram secrets, GitHub signatures/replay, concurrent event ingestion, Gmail cursor ordering/recovery/pagination/unread state, encryption, monitoring incidents/recovery/outbox/SSRF, structured output and event references, partial text and audio failure, acknowledgement crash recovery, real scheduler idempotency/global concurrency, strict tools, and bounded conversational function calling. Automated external-provider calls are mocked. The process suite now synchronizes fixture GitHub data, checks a controlled local HTTP failure, promotes an actual eight-hour scheduled job, retries a failed text delivery without discarding events, delivers mock-generated voice, restarts the real backend, reconciles unchanged source data and verifies the next report contains no already acknowledged events. Gmail tests cover mocked OAuth callback/replay/account restrictions, encrypted refresh tokens, the official SDK refresh flow, incremental persistence, duplicate prevention and sync failures. Monitoring tests use real loopback sockets and persisted incident/escalation/recovery state.

Verification on 2026-11-18:

| Classification                       | Result                                                                                                                                                                                         |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verified with real provider          | Telegram `getMe` matches `@StefanBriefingBot`; `getWebhookInfo` shows no polling conflict. The configured owner ID differs from the bot ID.                                                    |
| Verified with local services / mocks | Native MongoDB writes/indexes, Redis/Lua/jobs, local HTTP monitoring, owner authorization, commands/tools, scheduled text/voice delivery and restart recovery with mocked external transports. |
| Not verified live                    | OpenAI generation and speech, Telegram owner identity/commands/text/voice delivery, Gmail and GitHub. OpenAI key/model and optional-provider credentials are absent locally.                   |
| Failed                               | Docker MongoDB startup: Docker filesystem has no free space. Cleanup remains a manual action; no Docker data was deleted.                                                                      |

All **57 unit/integration tests** passed, along with type checking, ESLint, formatting and the TypeScript build, using isolated native MongoDB/Redis. Final checks also ran in an identical temporary copy to avoid macOS offloaded-file stalls; source/test/script/manifest hashes matched the working checkout. The verified build is present in `dist/`. The local `.env` itself fails smoke validation until `OPENAI_API_KEY` and `OPENAI_MODEL` are populated. Successful Telegram identity checks do not establish end-to-end delivery.

Fresh `npm ci` succeeds with npm 11.3 and 11.12 after the lockfile repair. npm 11.12 still reports an optional MongoDB GCP-metadata peer mismatch through `npm ls`; npm 11.3 installs the compatible nested peer. Local MongoDB connectivity and the full application tests pass with both installed trees. GCP database authentication remains outside this local verification.

Production dependency audit (`npm audit --omit=dev`) reports zero vulnerabilities. The full audit still reports 11 high-severity development-toolchain entries through one [unpatched picomatch ReDoS advisory](https://github.com/advisories/GHSA-fc5q-39xc-vjpf), updated 2026-11-17. No forced downgrade of Vitest/ESLint was applied. This remains a development dependency limitation, separate from the passing functional checks.

## Scope and next steps

This is an executable MVP, not a hosted deployment. Configure real accounts and perform the `/start` → demo `/brief` → voice → connected-source smoke test before relying on scheduled reports. Live provider behavior cannot be verified without those credentials.

Natural next additions are resumable large-mailbox backfills, full-body thread retrieval on demand, exhaustive GitHub reconciliation, configurable wall-clock schedules, immediate critical-incident alerts, a private delivery/retry dashboard, key rotation and audit-retention tooling, and an actual phone-call adapter. Multi-user operation and high-availability delivery need a broader authorization and delivery design.
