# WhatsApp Emulator

A self-contained WhatsApp Cloud API emulator for local development. It simulates the full WhatsApp Business API message flow — webhook delivery, outbound responses, delivery statuses — so your backend doesn't know it's not talking to Meta.

Comes with a browser-based WhatsApp Web UI and built-in SQLite message persistence, so conversations survive restarts.

## Architecture

```
[Browser :3000]  ←── WebSocket ──→  [UI Server :3000]
                                         |
[Your Backend]  ──POST /v24.0/.../messages──→ [Proxy :4004] ──→ [Emulator :4005]
                                         |
                                    intercepts messages,
                                    persists to SQLite,
                                    pushes to browser via WS
```

The proxy on `:4004` sits between your backend and the real emulator on `:4005`. It intercepts bot responses to display them in the UI and store them locally. Your backend only needs `WHATSAPP_API_BASE_URL_OVERRIDE=http://localhost:4004`.

## Quick Start

```bash
# Install
npm install

# Start the Web UI (includes emulator + proxy)
npm run ui
```

Open **http://localhost:3000** and start chatting. Make sure your backend is running and pointed at the emulator (see [Backend Integration](#backend-integration)).

## Configuration

All settings live in `config.yaml` at the package root. Environment variables override the YAML values.

```yaml
user:
  phone: "+1234567890"              # env: USER_PHONE
  name: "You"                       # env: USER_NAME

bot:
  name: "Bot"                       # env: BOT_NAME
  phone_number_id: "15551234567"    # env: WHATSAPP_PHONE_NUMBER_ID
  # business_account_id: "100000000000001"  # env: WHATSAPP_BUSINESS_ACCOUNT_ID (for templates)

# Optional: explicit session ID. If omitted, derived from user.phone.
# session_id: "my-custom-session-id"

server:
  ui_port: 3000                     # env: UI_PORT
  emulator_port: 4004               # env: EMULATOR_PORT
  # public_url: "http://host.docker.internal:4004"   # env: EMULATOR_PUBLIC_URL (base of media download URLs)

webhook:
  url: "http://localhost:8000/api/whatsapp/webhook"   # env: WEBHOOK_URL
  verify_token: "test-verify-token"                   # env: WHATSAPP_VERIFY_TOKEN
  # app_secret: "optional"                            # env: WHATSAPP_WEBHOOK_SECRET
  # health_paths: ["/health", "/api/health"]          # env: HEALTH_PATHS (comma-separated)

storage:
  db_path: "data/messages.db"       # env: DB_PATH (relative to CWD)
  # media_dir: "data/media"         # env: MEDIA_DIR (default: "media" next to the database)
  # media_max_mb: 100               # env: MEDIA_MAX_MB

media:
  strict_download: true             # env: MEDIA_STRICT_DOWNLOAD (token + 5-minute URLs, as on WhatsApp)

# WhatsApp Flows: Flow JSON file per flow_id (see "WhatsApp Flows" below)
# flows:                            # env: FLOWS="id=path,id=path"
#   my-flow-id: "flows/my_flow.json"

# Mock message templates (see "Message Templates" below)
# templates:
#   file: "examples/message-templates.json"   # env: TEMPLATES_FILE (relative to CWD)
#   require_token: true                       # env: TEMPLATES_REQUIRE_TOKEN
```

You can also point to a different config file:

```bash
CONFIG_PATH=./my-config.yaml npm run ui
```

### Session ID

Each session gets its own message history in SQLite. The session ID is determined by:

1. **Explicit** `session_id` in `config.yaml` — use this to pin a session across phone number changes.
2. **Derived** — if omitted, a deterministic UUID is generated from `user.phone` via SHA-256. Same phone always maps to the same session.

## Scripts

| Command | Description |
|---------|-------------|
| `npm run ui` | Start the Web UI with emulator, proxy, and SQLite persistence |
| `npm start` | Start the emulator only (no UI, no persistence) |
| `npm run simulate -- "Hello"` | Send a text message to the emulator from the CLI |
| `npm test` | Run the tests (local only: disposable instances on free ports) |

### Simulate Options

```bash
# Default sender
npm run simulate -- "Hello from WhatsApp!"

# Custom sender
npm run simulate -- "Hi there" --from +9725551234 --name "Ron"

# Via curl
curl -X POST http://localhost:4004/debug/messages/send-text \
  -H "Content-Type: application/json" \
  -d '{"from": "+1234567890", "name": "Test User", "message": "Hello!"}'
```

## Backend Integration

Set these environment variables in your backend to point it at the emulator instead of Meta's API:

```bash
export WHATSAPP_API_BASE_URL_OVERRIDE=http://localhost:4004
export WHATSAPP_PHONE_NUMBER_ID=15551234567
export WHATSAPP_ACCESS_TOKEN=test-token        # any string; only media retrieval checks that one is sent
export WHATSAPP_VERIFY_TOKEN=test-verify-token  # must match config.yaml
```

The emulator stands in for `graph.facebook.com`. Your backend code requires zero changes — only the base URL differs.

### Example: Two-Terminal Setup

```bash
# Terminal 1: Emulator + UI
npm run ui

# Terminal 2: Your backend
export WHATSAPP_API_BASE_URL_OVERRIDE=http://localhost:4004
export WHATSAPP_PHONE_NUMBER_ID=15551234567
export WHATSAPP_ACCESS_TOKEN=test-token
export WHATSAPP_VERIFY_TOKEN=test-verify-token
# start your backend however you normally do
```

Open http://localhost:3000, type a message, and watch the round-trip.

## Message Persistence

Messages are stored in a local SQLite database (`data/messages.db` by default) as they flow through the proxy:

- **User messages** — stored when sent from the UI
- **Bot messages** — stored when intercepted from your backend's response

On page refresh or restart, the UI loads the full conversation history from SQLite.

### API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/history` | Fetch all messages for the current session |
| `DELETE` | `/api/history` | Clear the current session's message history |
| `GET` | `/api/media/:id` | Fetch a stored file (add `?download=1` to force a download) |
| `POST` | `/api/send` | Send a text message (used by the UI); `503` if the backend health check fails |
| `POST` | `/api/send-media` | Send a file as the user (multipart): `file`, optional `kind` (`image`\|`video`\|`audio`\|`document`\|`sticker`, default by file type), `caption` (image, video, document), `voice=true` (audio). Answers `{messageId, mediaId}`; 400 for a kind the file can't be, 413 over `media_max_mb` (used by the UI) |
| `POST` | `/api/send-interactive` | Answer a button or list message: `{type: "button_reply"\|"list_reply", reply_id, reply_title, reply_description?, message_id}`. Posted to `webhook.url` by the emulator (used by the UI) |
| `POST` | `/api/send-flow-reply` | Submit a Flow: `{message_id, response}` — `response` is an object (`flow_token` added unless present) or a string sent verbatim as `response_json`. 404 unknown message, 409 already submitted (used by the UI) |
| `GET` | `/api/flows/:flowId` | The Flow JSON configured for a flow_id (404 when unmapped) |
| `GET` | `/api/health` | Health check for UI and emulator |

### Storage Location

The SQLite database is created at `data/messages.db` relative to the current working directory. The `data/` directory is git-ignored. To change the path:

```yaml
# config.yaml
storage:
  db_path: "/tmp/whatsapp-emulator/messages.db"
```

Or via env: `DB_PATH=/tmp/wa.db npm run ui`

## Files & Media

Files go both ways: what your backend sends is saved to disk and shown in the chat, and what you attach in the UI reaches your backend as a media message it can download.

### Receiving files from your backend

Images, documents, audio, video and stickers; both Cloud API ways of sending media work:

- **Upload, then send by id** — `POST /v24.0/<phone-number-id>/media` (multipart), then a message that references the returned id. The file is kept under that id.
- **Send by link** — `"document": {"link": "https://..."}`. The emulator downloads the link when the message arrives (10s timeout) and keeps a copy.

```bash
# Upload a file, then send it as a document
ID=$(curl -s http://localhost:4004/v24.0/15551234567/media \
  -F messaging_product=whatsapp -F type=application/pdf -F file=@report.pdf | jq -r .id)

curl -s http://localhost:4004/v24.0/15551234567/messages -H "Content-Type: application/json" -d '{
  "messaging_product": "whatsapp", "to": "1234567890", "type": "document",
  "document": {"id": "'"$ID"'", "filename": "report.pdf", "caption": "Q3 report"}
}'
```

### Sending files to your backend

Attach files with the paperclip, by dropping them on the chat, or by pasting. Each file waits in a tray where you pick what it is sent as and add a caption, then goes out as its own message:

| Send as | Offered for | Webhook `type` | Media object |
|---------|-------------|----------------|--------------|
| Image | `image/*` | `image` | `caption?`, `mime_type`, `sha256`, `id`, `url` |
| Video | `video/*` | `video` | `caption?`, `mime_type`, `sha256`, `id`, `url` |
| Audio | `audio/*` | `audio` | `mime_type`, `sha256`, `id`, `voice: false`, `url` |
| Voice message | `audio/*` | `audio` | same with `voice: true` (`audio/ogg` is reported as `audio/ogg; codecs=opus`) |
| Document | any file | `document` | `caption?`, `filename`, `mime_type`, `sha256`, `id`, `url` |
| Sticker | `image/webp` | `sticker` | `mime_type`, `sha256`, `id`, `animated`, `url` |

Your backend then fetches the file exactly as from WhatsApp, on the emulator port:

```bash
# 1. The media id from the webhook → a download URL (valid for 5 minutes)
curl -s http://localhost:4004/v24.0/<media-id> -H "Authorization: Bearer test-token"
# {"messaging_product":"whatsapp","url":"http://localhost:4004/whatsapp_business/attachments/?mid=...","mime_type":"image/jpeg","sha256":"...","file_size":3610,"id":"..."}

# 2. The bytes, with the token again
curl -s "<url>" -H "Authorization: Bearer test-token" -o file.jpg
```

The `url` in the webhook itself (WhatsApp includes one since November 2025) can be downloaded directly, the same way. Ids of files your backend uploaded resolve too.

**Strict by default**, like WhatsApp: both requests are refused without an `Authorization: Bearer` header (the token's value isn't checked), and a download URL answers 404 once it is 5 minutes old; get a new one from `GET /{media-id}`. A refused request is explained in the emulator's console and in the chat. `media.strict_download: false` (or `MEDIA_STRICT_DOWNLOAD=false`) turns both checks off.

**Reaching the URL:** the URL from `GET /{media-id}` uses the host your backend called, so it works from a container (`host.docker.internal:4004`) or through a tunnel. The `url` inside a webhook has no request to go by and uses `http://localhost:4004`; set `server.public_url` if your backend downloads from it and can't reach that.

Without the UI: `curl -F file=@report.pdf -F caption="Q3 report" http://localhost:3000/api/send-media`.

Files are sent as they are: a photo isn't re-encoded to JPEG as WhatsApp's apps do.

### Storage and display

**Where files go:** `data/media/`, next to the SQLite database (or `storage.media_dir`), named `<media id>.<original file name>`. They stay until you delete them — resetting the session clears the messages, not the files. `GET /api/media/<id>` serves any stored file.

**How they're shown:** images and stickers inline (click to open full size), video and audio with a player, documents as a file card with a download button. Media in the header of an interactive or template message appears above its text. If a file can't be obtained (unknown media id, failed download) the message shows what went wrong instead.

**Limits:** files up to `media_max_mb` (100 by default) are accepted, of any type, in both directions. `image` messages still need a JPEG or PNG up to 5 MB, as on WhatsApp.

## WhatsApp Flows

A Flow message from your backend (`interactive.type: "flow"`) shows its button (`flow_cta`) in the chat; clicking it opens the Flow in a WhatsApp-like sheet. Meta keeps a Flow's JSON by `flow_id`; the emulator reads it from a file you map:

```yaml
flows:
  my-flow-id: "flows/my_flow.json"    # flow_id (or flow_name) → Flow JSON, relative to CWD
```

Or `FLOWS="my-flow-id=flows/my_flow.json,other-id=flows/other.json"` (overrides the YAML per id). The file is read each time the Flow is opened, so edits apply without a restart.

**Mapped Flow:** the sheet opens the screen named in `flow_action_payload.screen` (or the first), binds `${data.*}` from the payload and `${form.*}` from the inputs (also inside backtick expressions), and walks `navigate` actions from screen to screen (‹ goes back). Supported: TextHeading, TextSubheading, TextBody, TextCaption, RichText, TextInput, TextArea, Dropdown, RadioButtonsGroup, CheckboxGroup, ChipsSelector, OptIn, DatePicker, CalendarPicker (single or `range`; `min-date`, `max-date`, `unavailable-dates`, `include-days`), EmbeddedLink, Image, Footer (`navigate`, `complete`, `update_data`, `open_url`), Form, If and Switch. Required fields keep the Footer disabled until filled. Anything else (NavigationList, PhotoPicker, DocumentPicker, …) shows as a labelled placeholder, and `data_exchange` gets a note, since the emulator doesn't call your Flow endpoint. Hebrew and Arabic Flows read right to left, with Hebrew / Arabic month and weekday names. Dates are sent as `YYYY-MM-DD` (a DatePicker in Flow JSON before 5.0 sends a timestamp in ms, as WhatsApp did).

**Unmapped Flow:** the sheet shows the message's `flow_action_payload` and a JSON editor; what you type is sent as `response_json` exactly as written. A Flow sent with `mode: "draft"` shows a Draft badge.

**Answering with raw JSON:** the `{ }` button in the sheet's header switches a mapped Flow to the JSON editor (an unmapped one is always in it), pre-filled with `flow_token` and the current screen's `complete` payload. Use it for negative tests — a wrong `flow_token`, a date you never offered, a missing field.

**What your backend receives** on `complete` — an inbound message in Meta's envelope, signed with `X-Hub-Signature-256` when `app_secret` is set:

```json
{
  "context": { "from": "15551234567", "id": "wamid.<id your backend got back for the Flow message>" },
  "from": "1234567890",
  "id": "wamid.…",
  "timestamp": "1761562800",
  "type": "interactive",
  "interactive": {
    "type": "nfm_reply",
    "nfm_reply": { "name": "flow", "body": "Sent", "response_json": "{\"flow_token\":\"…\",\"date\":\"2026-11-03\"}" }
  }
}
```

`response_json` is the `complete` payload with `flow_token` added. `context` is left out when the Flow message's id isn't known (e.g. it was stored by an older version). Button and list replies arrive the same way (`button_reply` / `list_reply`), with `context` too. Once submitted, the Flow's button is disabled; if your webhook didn't take the answer, the chat shows the error and the Flow can be submitted again. A Flow can also be answered after a page reload, from history.

## Message Templates

A backend that lists its message templates, or fetches one by id before sending it, can read mock ones from the emulator. Put them in a JSON file in the shape Graph returns, and name the business account they belong to:

```yaml
bot:
  phone_number_id: "15551234567"
  business_account_id: "100000000000001"      # env: WHATSAPP_BUSINESS_ACCOUNT_ID
templates:
  file: "examples/message-templates.json"     # env: TEMPLATES_FILE
```

`business_account_id` is the id your backend puts in `/<business account id>/message_templates`. It is a different object from the phone number and must have a different id. Without a `templates:` section (or `TEMPLATES_FILE`) nothing changes: these reads are not answered.

**Supported reads** (any `vN.N` version):

| Request | Answer |
|---------|--------|
| `GET /v24.0/<business account id>/message_templates` | `{"data": [...]}` in file order. Filters: `status`, `language`, `category` (exact), `name` (contains). `limit` (default 25) and `after` page through it; `paging.cursors.after` and `paging.next` are there only when another page exists |
| `GET /v24.0/<template id>?fields=...` | The same object the list has |

```bash
curl -s -H "Authorization: Bearer test" \
  "http://localhost:4004/v24.0/100000000000001/message_templates?status=APPROVED&language=he&limit=100"
curl -s -H "Authorization: Bearer test" \
  "http://localhost:4004/v24.0/900000000000001?fields=id,name,language,status,components"
```

`fields` takes top-level names; `id` is always included, a field the template doesn't have is left out, and without `fields` you get the whole object. An unknown template id or another business account gets Graph's missing-object error (`code` 100, `error_subcode` 33). Media lookups share the path `GET /v24.0/<id>`, so an unknown id counts as a template only if `fields` names a template field such as `name` or `components`.

Creating, editing, deleting and approving templates are not emulated, and a template message you send is not checked against these templates. `npm start` (the emulator without the proxy) doesn't serve them.

**The file** is a Graph collection. [`examples/message-templates.json`](examples/message-templates.json) is a complete one, with Hebrew, positional and named parameters:

```json
{
  "data": [
    {
      "id": "900000000000001",
      "name": "appointment_reminder",
      "language": "he",
      "status": "APPROVED",
      "category": "UTILITY",
      "parameter_format": "POSITIONAL",
      "components": [
        {
          "type": "BODY",
          "text": "שלום {{1}}, זוהי תזכורת לתור בתאריך {{2}} בשעה {{3}}.",
          "example": { "body_text": [["דנה", "14/03/2027", "10:30"]] }
        }
      ]
    }
  ]
}
```

- **Required:** all of the fields above, except `example`. `id` is a string, not a number, and each language version has its own; a name appears once per language. `components` needs a `BODY`.
- **Optional:** `quality_score` (`{"score": "GREEN"}`), `rejected_reason`, `last_updated_time`. Any other field is served as it is. A `paging` object in the file is ignored.
- Templates can also be written in the YAML, as a list under `templates.items`. With both, the file's come first.

**Paths** resolve from the directory you start the emulator in, like the database path. **Environment variables win** over the YAML, each for its own key: `TEMPLATES_FILE` replaces `templates.file` (`templates.items` still apply), `WHATSAPP_BUSINESS_ACCOUNT_ID` replaces `bot.business_account_id`, and `TEMPLATES_REQUIRE_TOKEN` replaces `templates.require_token`. An empty variable counts as unset.

**Access token:** as on WhatsApp, a read needs one (`Authorization: Bearer …`, or `access_token` in the query); any value will do. Set `templates.require_token: false` to allow reads without it.

The templates are read and checked once, at startup: restart to apply an edit. If something is wrong the emulator doesn't start, and lists every problem with its place, e.g. `data[2].id must be a string: put the id in quotes`.

## Web UI Features

- WhatsApp Web dark theme
- Real-time messages via WebSocket
- Interactive button messages (clickable)
- Interactive list messages (picker UI)
- CTA URL buttons
- WhatsApp Flows: the Flow JSON rendered in a sheet, or a raw JSON editor (see [WhatsApp Flows](#whatsapp-flows))
- Template message rendering
- Images, stickers, video, audio and documents rendered in the chat, stored locally
- Attach files (paperclip, drag & drop, paste) and send them as image, video, audio, voice message, document or sticker, with captions
- Typing indicator with auto-hide
- Delivery status ticks (✓ sent, ✓✓ delivered, ✓✓ read)
- Emoji reactions
- RTL text support (auto-detected)
- Message history persistence across restarts
- History messages render without interactive controls (buttons are display-only), except a Flow's button, which works until the Flow is submitted

## Project Structure

```
whatsapp-emulator-ui/
├── config.yaml          # Emulator configuration
├── package.json
├── examples/
│   └── message-templates.json  # Synthetic templates (see Message Templates)
├── test/                # npm test
├── src/
│   ├── server.mjs       # Main entry: UI server, proxy, WebSocket, persistence
│   ├── webhook.mjs      # Posts button, list and Flow replies to your webhook (Meta envelope)
│   ├── config.mjs       # YAML config loader with env-var overrides
│   ├── store.mjs        # SQLite message store (better-sqlite3)
│   ├── media.mjs        # Local file store for media, upload parsing, link download
│   ├── templates.mjs    # Mock message templates: validation and Graph reads
│   ├── emulator.mjs     # Standalone emulator (no UI)
│   ├── simulate.mjs     # CLI message sender
│   └── ui/
│       ├── index.html   # WhatsApp Web UI (single-page app)
│       └── styles.css   # Dark theme styles
└── data/                # SQLite database + received files (git-ignored)
    ├── messages.db
    └── media/           # Files sent either way, as <media id>.<file name>
```

## Troubleshooting

### Port conflicts

The emulator uses three ports: UI (3000), proxy (4004), internal emulator (4005). If any are in use:

```bash
# Check what's using the port
lsof -i :4004

# Use different ports
UI_PORT=3001 EMULATOR_PORT=4006 npm run ui
```

### Backend not receiving webhooks

- Verify `webhook.url` in `config.yaml` points to your backend
- Check that your backend is running and `/api/whatsapp/webhook` is reachable
- Ensure `verify_token` matches between config and backend
- Button, list and Flow replies are posted to `webhook.url` by the emulator itself; if that fails, the chat shows the error and the reply keeps one tick

### "Backend is not reachable" when sending from the UI

Before sending a text message, the UI server probes `/health`, then `/api/health`, on the webhook URL's origin (first 2xx wins). If your backend serves its health check elsewhere, set `webhook.health_paths` or `HEALTH_PATHS`:

```bash
HEALTH_PATHS=/status,/api/v1/health npm run ui
```

### A Flow opens as a JSON editor

The Flow's `flow_id` has no entry under `flows:`, or its file can't be read or has no `screens` (the sheet says which). Check the `[flows] <id> → <path>` lines at startup — a missing file is marked `(file not found)` — and look for `[flows] No Flow JSON configured for flow_id "<id>"`, logged when such a Flow arrives. The key must be the id your backend actually sends (for a real Meta Flow, its numeric id from the backend's env), not a local name. After adding the mapping, open the Flow again; no restart is needed.

### Template reads fail

- A 404 HTML page: no templates are configured. Look for `[templates] Serving <n> for business account <id>` at startup, and check that the config file you meant was loaded (`[config] Loaded …`).
- `code` 100, `error_subcode` 33 on the list: your backend asks for another business account. The console names the configured one.
- `code` 104: the request had no access token (see [Message Templates](#message-templates)).

### Backend responses not reaching the emulator

- Set `WHATSAPP_API_BASE_URL_OVERRIDE=http://localhost:4004` (the **proxy** port, not 4005)
- Ensure `WHATSAPP_PHONE_NUMBER_ID` matches `bot.phone_number_id` in config

### Messages not persisting

- Check that `data/` directory is writable
- Look for SQLite errors in the console output
- Verify the session ID is stable (check the banner output on startup)

### ESM errors

Requires Node.js 22+. The emulator package is ESM-only.