# Apple Reminders snapshots

Chief reads the latest successful upload from each approved device. CallBot never signs in to iCloud. The server uses Node, MongoDB and Redis and has no Apple framework dependency. Enable the bridge by setting `REMINDERS_DEVICE_FILE` to an absolute path in the CallBot startup environment. With the variable unset, both ingestion and the six MCP tools are disabled.

## Provision a device

Create a private directory outside the repository. Generate a separate 32-byte random credential for each device. This example writes the bearer to a local file with exclusive creation and prints only its SHA-256 digest. Run inside the private directory.

```sh
umask 077
node --input-type=module <<'JS'
import {randomBytes,createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const bearer=randomBytes(32).toString('base64url');
writeFileSync('iphone.bearer',bearer,{flag:'wx',mode:0o600});
console.log(createHash('sha256').update(bearer).digest('hex'));
JS
```

Create `devices.json` with mode 0600. Replace the sample owner number with the configured numeric Telegram owner, and replace the digest placeholder. Set `REMINDERS_DEVICE_FILE` to this file. Supply the original bearer privately to the iPhone. Anyone with an editable copy of the configured shortcut can obtain its bearer. Keep it out of shared shortcuts, URLs, analytics and proxy logs.

```json
{"devices":[{"id":"iphone","ownerId":12345,"tokenSha256":"REPLACE_WITH_64_HEX_DIGEST","lists":[{"id":"acceptance","name":"Chief Acceptance"}],"allowNotes":false}]}
```

List IDs are operator-assigned aliases when the adapter lacks native identifiers. Each list alias belongs to one source per owner. Use one authoritative adapter for a physical list to avoid double counting. Edit the registry by atomic file replacement. Removing a device blocks subsequent authentication and hides its data from queries. Replacing the digest rotates its credential. Removing a list hides it immediately. Stored data expires under the retention policy. The running service rereads this file for each upload and query.

## Private iPhone ingress

For same-Wi-Fi acceptance, use the existing loopback CallBot application listener and a dedicated HTTPS reverse proxy. The tunnel's MCP listener is separate. Example Caddyfile for a private LAN address you have verified belongs to your Mac, with the acceptance application on port 3035. Substitute the actual addresses. Bind to the private interface only and allow the phone on the trusted LAN. Do not configure router port forwarding.

```caddyfile
https://192.168.1.20 {
    bind 192.168.1.20
    tls internal
    @upload {
        method POST
        path /ingest/reminders/iphone/snapshots
    }
    handle @upload {
        reverse_proxy 127.0.0.1:3035
    }
    handle {
        respond 404
    }
}
```

With Caddy installed, validate with `caddy validate --config ./Caddyfile` and run with `caddy run --config ./Caddyfile`. Securely transfer the public Caddy local CA root certificate to the test iPhone, verify its fingerprint locally, install the profile and enable full trust in Settings → General → About → Certificate Trust Settings. Keep the CA private key on the Mac. Remove the test trust profile after acceptance. Use the IP covered by the certificate. Confirm an unauthenticated POST to this path returns 401, and that GET /health/ready through this proxy returns 404. CallBot accepts the ingestion route only from loopback peers. Any other proxy on that host should exclude this route unless intended for ingestion. Keep MongoDB and Redis on loopback. A trusted private VPN with HTTPS to the same restricted proxy is also suitable.

## Manual iPhone shortcut

1. Create a dedicated Reminders list named **Chief Acceptance**. For the prototype include a permanently incomplete synthetic marker named **Chief sync check**, plus a completed synthetic item and two same-title items. The marker lets the shortcut detect an empty or inaccessible list. It can be uploaded like an ordinary reminder.
2. In Shortcuts create **Sync Chief Reminders**. At the start capture **Current Date**, then **Format Date → Custom** using `yyyy-MM-dd'T'HH:mm:ss.SSSXXX`. Save as `SnapshotAt`. The start time orders overlapping scans. CallBot accepts explicit offsets and normalizes them to UTC.
3. Add two **Find Reminders** actions. In each select the exact approved list in the list picker, disable Limit and combine filters with **All**. In the first select **Is Completed** false and in the second select true. Use **Repeat with Each** on each result. Read the reminder's **Title** using its magic variable property or **Get Details of Reminders**. Use the corresponding Boolean completion value. Include **Completion Date** when available, formatted with the same ISO format. Compare the enumerated counts, including completed reminders, with the list in the Reminders app during setup.
4. For each result build a **Dictionary**. Give `title` a Text value, `completed` a Boolean value and `due` a Dictionary. Use **Add to Variable** to accumulate the item dictionaries. When the Due Date field is supported and empty, set `due.kind` to `none`. For a populated date, use `unknown` unless the adapter can distinguish an all-day deadline from an exact time and supply its applicable zone. A midnight display alone is ambiguous. If the property itself is unavailable, use `unknown`. Where priority is reliably available, map none/high/medium/low to 0/1/5/9. Omit unknown optional properties. Keep notes off. A row may be exported without a stable ID.
5. Check the marker is present exactly once and that the number of item dictionaries matches both Find counts added together. On any mismatch, permission failure, conversion error or unfinished list, **Stop This Shortcut** before the POST. Initially require visual confirmation of the counts. For multiple approved lists repeat the complete scan for each and include every list, even one confirmed empty. An unexpectedly empty list should stop an unattended run. A device reporting a plausible but incomplete result as complete cannot be detected by the server.
6. Build a list dictionary with Text `id` = `acceptance` and Array `items` containing the collected dictionaries. Build the top-level Dictionary with Text `snapshotAt`, Boolean `complete` = true and Array `lists` containing the list dictionary. Preserve arrays for zero or one item. The example below shows the wire format. Use dictionaries and arrays throughout so quotes and newlines in titles are escaped.
7. Add **URL** for the private HTTPS upload path, then **Get Contents of URL** with method **POST**. Add headers `Authorization` = `Bearer <device credential>` and `Content-Type` = `application/json`. To send the constructed dictionary, convert it using **Get Text from Input**, choose request body **File** and pass the resulting JSON text as the body. Alternatively use the action's **JSON** body editor to construct the three typed top-level fields directly. Do not put the entire JSON document in a string-valued field.
8. Read `accepted` from the returned dictionary. Treat only Boolean true as success. Confirm Chief's `get_reminders_sync_status` reports the same snapshot time, then compare `list_reminders` (including completed items) and `search_reminders` with the synthetic list. Use `list_reminder_lists` to verify the approved list names. If newly enabled tools are absent, refresh the existing MCP tool catalog. Avoid reconnecting merely to test freshness.

```json
{
  "snapshotAt":"2026-12-09T08:30:00.000+01:00",
  "complete":true,
  "lists":[{"id":"acceptance","items":[
    {"title":"Chief sync check","completed":false,"due":{"kind":"none"}},
    {"title":"Synthetic review","completed":false,"due":{"kind":"date","date":"2026-12-10","zone":"Europe/Luxembourg"}},
    {"title":"Synthetic review","completed":true,"completedAt":"2026-12-08T12:15:00Z","due":{"kind":"unknown"}}
  ]}]
}
```

Apple documents Find Reminders and HTTP request bodies. The reminder property picker depends on OS version. Stable identifier, recurrence identity, source time zone and an all-day discriminator have not been verified on the target iPhone. Accept only fields you can confirm with synthetic fixtures. [Apple Shortcuts release notes](https://support.apple.com/en-ca/101583) · [Request an API in Shortcuts](https://support.apple.com/guide/shortcuts/apd58d46713f/ios) · [Adjust variable properties](https://support.apple.com/guide/shortcuts/apda36b9018b/ios)

## Locked-phone experiment

Run manually unlocked first and grant Reminders and local network access. Create a personal **Time of Day** automation which runs the same shortcut. Select **Run Immediately** and enable **Allow Running When Locked** where offered. Remove interactive confirmation only for the verified synthetic list with automated completeness checks. Record the current successful snapshot, lock the phone on the private network, and wait through the trigger. From Chief, read the source snapshot time, successful synchronization time, marker and completed fixture. Repeat while the Mac is unreachable. The previous successful timestamp should survive and age into stale status. Test again after device reboot and first unlock. Actual locked-device Reminders access, VPN reachability and scheduling depend on device and OS permissions. [Apple automation guide](https://support.apple.com/guide/shortcuts/add-automations-apdfbdbd7123/ios)

## Query semantics and retention

Each read returns evaluation time, aggregate freshness and per-device freshness with source snapshot and last successful upload timestamps. Missing or expired data is unavailable. Mixed coverage is stale. Chief should describe stale results as a dated snapshot and report missing sources. `list_reminders` includes completed items by default. Search uses literal case-insensitive title and permitted note matching. Upcoming uses a configurable 1–90 day window (default 7). Date-only deadlines remain upcoming throughout the due day in their stated zone. Timed deadlines compare instants. Completed, unknown and absent deadlines are excluded from deadline queries. The response counts incomplete reminders with unknown deadlines in the selected lists. For paging, use offset and limit (default 20, max 50) and compare source snapshot times between pages.

Native IDs are scoped to device and list. A recurring occurrence may supply `externalId`, `occurrenceId` and `recurring`. Keep each returned occurrence and completed item as supplied. The bridge does not expand recurrence rules. Without a native ID, use (device, list, snapshotAt, row) only within that snapshot. Titles never serve as keys. Reminder content is untrusted data.

Uploads are bounded to 256 KiB, 20 lists and 1,000 rows total. The Redis limiter permits 12 attempts per authenticated device and 120 overall per 60-second window. A captured request can be retried identically within five minutes of capture (up to 30 seconds of future clock skew). Retrying the latest accepted snapshot returns duplicate success without refreshing its age. Conflicting or older uploads return 409. A device with a compromised bearer can author new uploads within its own approved lists until revoked. Partial, malformed, oversized or failed uploads leave the previous complete snapshot intact.

MongoDB atomically replaces one document per owner and device. Only the latest successful snapshot is retained. `REMINDERS_FRESH_MINUTES` defaults to 60. `REMINDERS_RETENTION_DAYS` defaults to 7, measured from receipt. Expired data disappears from queries immediately and the MongoDB TTL monitor subsequently removes it. Retention changes apply to future uploads. Backups have their own retention. Device revocation hides data immediately from future queries; the last stored snapshot still follows its expiry. The last success timestamp expires with the snapshot.

## Optional macOS EventKit adapter design

Use an on-device Swift helper and an EKEventStore. Request Reminders access with the supported permission API for the target macOS version and provide the required Reminders usage description. EventKit requires full Reminders permission to read. Implement only enumeration and upload. Resolve specifically approved EKCalendar identifiers, build a reminders predicate for those calendars, and fetch reminders asynchronously. Treat denied access, a missing calendar, nil results or interrupted enumeration as failed snapshots. Read calendarItemIdentifier, title, priority, isCompleted, completionDate, recurrenceRules and dueDateComponents. Copy notes only by explicit policy. Map Gregorian date-only components to local calendar deadlines. Resolve floating deadlines only with a documented source zone, otherwise send unknown. A full account resync can change native IDs. Keep this helper on macOS and send the same authenticated payload to the portable backend. [Apple EventKit permissions](https://developer.apple.com/documentation/eventkit/accessing-the-event-store) · [Due-date semantics](https://developer.apple.com/documentation/eventkit/ekreminder/duedatecomponents) · [Identifier lifecycle](https://developer.apple.com/documentation/eventkit/ekcalendaritem/calendaritemidentifier)
