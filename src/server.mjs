#!/usr/bin/env node
import { WhatsAppEmulator } from "@whatsapp-cloudapi/emulator";
import express from "express";
import { createServer } from "http";
import { WebSocketServer } from "ws";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { createHmac, randomBytes } from "crypto";

import { loadConfig, readFlows } from "./config.mjs";
import { TemplateConfigError, templateRoutes } from "./templates.mjs";
import { MessageStore } from "./store.mjs";
import { MediaStore, describeMedia, downloadLink, isAnimatedWebp, kindAccepts, mediaKind, readMultipart, resolveMime } from "./media.mjs";
import { inboundInteractive, inboundMedia, newWamid, postInbound } from "./webhook.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ─── CLI argument parsing ─────────────────────────
const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(`
Usage: wa-emulator [options]

Options:
  -c, --config <path>  Path to config YAML (default: wa-emulator-config.yaml in CWD)
  -h, --help           Show this help message

Examples:
  wa-emulator
  wa-emulator -c my-config.yaml
  npx whatsapp-emulator-ui -c config.yaml
`);
  process.exit(0);
}

let configPath;
for (let i = 0; i < argv.length; i++) {
  if ((argv[i] === "--config" || argv[i] === "-c") && argv[i + 1]) {
    configPath = argv[++i];
  }
}

// ─── Configuration & Storage ──────────────────────
function readConfig() {
  try {
    return loadConfig(configPath);
  } catch (err) {
    if (!(err instanceof TemplateConfigError)) throw err;
    console.error(`[templates] ${err.message}`);
    process.exit(1);
  }
}

const cfg = readConfig();
const store = new MessageStore(cfg.dbPath);
const mediaStore = new MediaStore(cfg.mediaDir);
const MEDIA_LIMIT_MB = Number((cfg.mediaMaxBytes / 1024 / 1024).toFixed(1));
console.log(`[media] Storing files in ${cfg.mediaDir}`);
if (!cfg.strictDownload) console.log("[media] strict_download is off: media is served without a token, and its URLs never expire");

const INTERNAL_EMULATOR_PORT = cfg.emulatorPort + 1;

const emulatorConfig = {
  businessPhoneNumberId: cfg.phoneNumberId,
  port: INTERNAL_EMULATOR_PORT,
  webhook: {
    url: cfg.webhookUrl,
    verifyToken: cfg.verifyToken,
    appSecret: cfg.appSecret,
    timeout: 5000,
  },
};

// Start the emulator on the internal port
const emulator = new WhatsAppEmulator(emulatorConfig);
await emulator.start();
console.log(`Emulator running on internal port ${INTERNAL_EMULATOR_PORT}`);

for (const [flowId, file] of cfg.flows) {
  console.log(`[flows] ${flowId} → ${file}${existsSync(file) ? "" : " (file not found)"}`);
}

// The Flow JSON file for a flow_id. On a miss the config file is read again,
// so a mapping added while the emulator runs applies on the next open.
function flowFile(flowId) {
  if (flowId == null) return undefined;
  if (!cfg.flows.has(flowId) && cfg.configFile) cfg.flows = readFlows(cfg.configFile) ?? cfg.flows;
  return cfg.flows.get(flowId);
}

// Said once per flow_id: without a mapping the Flow can only be answered as raw JSON
const unmappedFlowsWarned = new Set();
function warnIfUnmapped(flow) {
  if (!flow || flowFile(flow.id) || unmappedFlowsWarned.has(flow.id)) return;
  unmappedFlowsWarned.add(flow.id);
  console.warn(`[flows] No Flow JSON configured for flow_id "${flow.id}": add it under flows: in the config. Until then the UI answers it with a JSON editor.`);
}

// Who replies (button, list and Flow answers are posted to the webhook by us,
// see webhook.mjs), with the business numbers the library uses
const webhookTarget = {
  url: cfg.webhookUrl,
  appSecret: cfg.appSecret,
  phoneNumberId: emulator.config.server.businessPhoneNumberId,
  displayPhoneNumber: emulator.config.server.displayPhoneNumber,
  contactName: cfg.userName,
};
const USER_WA_ID = cfg.userPhone.replace(/^\+/, "");

// ─── WebSocket broadcast (shared by both servers) ───

const clients = new Set();

function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const client of clients) {
    if (client.readyState === 1) client.send(msg);
  }
}

// ─── Proxy server on EMULATOR_PORT ───
// Intercepts all Cloud API requests, extracts bot messages, forwards to real emulator

const PROXY_TIMEOUT_MS = parseInt(process.env.PROXY_TIMEOUT || "300") * 1000;

function proxySignal() {
  return PROXY_TIMEOUT_MS > 0
    ? { signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) }
    : {};
}

const proxyApp = express();
proxyApp.use(express.json({ limit: "10mb" }));

// Answer the Graph reads of the configured message templates here. Before every
// other route: GET /:version/:id is also how a media object is looked up.
if (cfg.templates) {
  const { items, businessAccountId, file } = cfg.templates;
  proxyApp.use(templateRoutes(cfg.templates, { phoneNumberId: cfg.phoneNumberId }));
  console.log(`[templates] Serving ${items.length} for business account ${businessAccountId}${file ? ` (${file})` : ""}`);
}

// Intercept bot messages: POST /:version/:phoneNumberId/messages
proxyApp.post("/:version/:phoneNumberId/messages", async (req, res) => {
  // Actual bot messages go to the UI and SQLite once the emulator has answered,
  // so they carry the id the backend got back (a reply's `context.id`)
  let botMessage = null;
  const showBotMessage = () => {
    const msg = botMessage;
    botMessage = null;
    if (!msg) return;
    broadcast({ type: "bot_message", message: msg });
    try {
      store.save(cfg.sessionId, msg);
    } catch (err) {
      console.error("[store] Could not save bot message:", err.message);
    }
  };

  try {
    const body = req.body;
    const { version, phoneNumberId } = req.params;

    const isMarkAsRead = body.status === "read" && body.message_id;
    const hasTypingIndicator = body.typing_indicator != null;
    const isLegacyTypingIndicator =
      body.type === "text" && !body.text && body.recipient_type === "individual";
    const isBotMessage = !isMarkAsRead && !isLegacyTypingIndicator;

    if (isBotMessage) {
      botMessage = extractBotMessage(body);
      if (botMessage) {
        await attachMedia(botMessage, body, {
          version,
          phoneNumberId,
          authorization: req.headers.authorization,
        });
        warnIfUnmapped(botMessage.flow);
      }
    }

    if (hasTypingIndicator || isLegacyTypingIndicator) {
      broadcast({ type: "typing", from: "bot" });
    }

    if (isMarkAsRead) {
      broadcast({
        type: "status",
        messageId: body.message_id,
        status: "read",
        timestamp: Date.now(),
      });
    }

    // Forward to real emulator
    const proxyResp = await fetch(
      `http://localhost:${INTERNAL_EMULATOR_PORT}/${version}/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(req.headers.authorization
            ? { Authorization: req.headers.authorization }
            : {}),
        },
        body: JSON.stringify(body),
        ...proxySignal(),
      }
    );

    let data;
    try { data = await proxyResp.json(); } catch { data = { success: true }; }

    if (botMessage && proxyResp.ok && data.messages?.[0]?.id) botMessage.wamid = data.messages[0].id;
    showBotMessage();

    // Broadcast delivery statuses for actual messages
    if (!isMarkAsRead && !isLegacyTypingIndicator && data.messages?.[0]) {
      const messageId = data.messages[0].id;
      setTimeout(() => {
        broadcast({ type: "status", messageId, status: "sent", timestamp: Date.now() });
      }, 200);
      setTimeout(() => {
        broadcast({ type: "status", messageId, status: "delivered", timestamp: Date.now() });
      }, 800);
    }

    res.status(proxyResp.status).json(data);
  } catch (err) {
    showBotMessage();
    console.error(`[proxy] Error forwarding /${req.params.version}/${req.params.phoneNumberId}/messages:`, err.message);
    res.status(502).json({ error: "Failed to proxy to emulator", detail: err.message });
  }
});

// Intercept media uploads: POST /:version/:phoneNumberId/media
// The emulator library keeps only metadata for an upload (and only accepts
// JPEG/PNG up to 5MB), so the bytes are kept here. The library still issues
// the id whenever it accepts the file, so `image` messages keep validating.
proxyApp.post("/:version/:phoneNumberId/media", async (req, res) => {
  const { version, phoneNumberId } = req.params;
  const tooLarge = `File size exceeds ${MEDIA_LIMIT_MB}MB limit`;
  try {
    let form;
    try {
      form = await readMultipart(req, cfg.mediaMaxBytes);
    } catch (err) {
      const isSizeError = err instanceof RangeError || err.cause instanceof RangeError;
      return res.status(400).json(apiError(isSizeError ? tooLarge : err.message));
    }

    const part = form.get("file");
    if (!part || typeof part === "string") {
      return res.status(400).json(apiError("File is required for media upload"));
    }
    if (form.get("messaging_product") !== "whatsapp") {
      return res.status(400).json(apiError('messaging_product must be "whatsapp"'));
    }
    if (part.size > cfg.mediaMaxBytes) return res.status(400).json(apiError(tooLarge));

    // As on WhatsApp, the `type` field names the file's MIME type; the part's
    // own content type is only a fallback.
    const file = new File([part], part.name || "upload", { type: form.get("type") || part.type });
    const upstream = await registerWithEmulator(version, phoneNumberId, file, req.headers.authorization);
    let id = upstream.data.id;
    if (!upstream.ok) {
      // Wrong version / phone number id: answer exactly as the library did.
      // A ValidationError means it only objected to the file itself (its
      // type or size), which WhatsApp allows for documents, audio and video.
      if (upstream.data.error?.type !== "ValidationError") {
        return res.status(upstream.status).json(upstream.data);
      }
      id = mediaStore.newId();
    }

    const info = mediaStore.save({
      id,
      buffer: Buffer.from(await file.arrayBuffer()),
      fileName: file.name,
      mimeType: file.type,
    });
    console.log(`[media] Stored upload ${info.file} (${info.size} bytes)`);
    res.json({ id: info.id });
  } catch (err) {
    console.error(`[proxy] Error handling /${version}/${phoneNumberId}/media:`, err.message);
    res.status(502).json({ error: "Failed to proxy to emulator", detail: err.message });
  }
});

// Retrieve a media URL: GET /:version/:mediaId, which the backend calls with
// the id from a webhook (or one it uploaded). The library has no such route.
proxyApp.get("/:version/:mediaId", (req, res, next) => {
  if (!/^v\d+\.\d+$/.test(req.params.version)) return next(); // /debug/health and the like
  const id = req.params.mediaId;
  if (cfg.strictDownload && !hasBearer(req)) {
    const body = graphError("An access token is required to request this resource.", { type: "OAuthException", code: 104 });
    return refuseMedia(res, 400, body, `GET /${req.params.version}/${id} came without an Authorization: Bearer header`);
  }

  // As on WhatsApp, a phone_number_id that isn't the media's own hides it
  const phoneNumberId = req.query.phone_number_id;
  const info = phoneNumberId && phoneNumberId !== webhookTarget.phoneNumberId ? null : mediaStore.get(id);
  if (!info) {
    console.warn(`[media] GET /${req.params.version}/${id}: no such media`);
    const message = `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api`;
    return res.status(400).json(graphError(message, { subcode: 33 }));
  }
  res.json({
    messaging_product: "whatsapp",
    url: mediaDownloadUrl(info.id, req),
    mime_type: info.mimeType,
    sha256: mediaStore.sha256(info.id),
    file_size: info.size,
    id: info.id,
  });
});

// Download media from the URL handed out above or in a webhook. WhatsApp wants
// the access token here too, and its URLs stop working after 5 minutes.
proxyApp.get("/whatsapp_business/attachments", (req, res) => {
  const mid = String(req.query.mid ?? "");
  const ext = String(req.query.ext ?? "");
  const notFound = apiError("Media not found", "NotFoundError", 404);
  if (cfg.strictDownload) {
    if (!hasBearer(req)) {
      const body = apiError("Authentication credentials are missing", "OAuthException", 401);
      return refuseMedia(res, 401, body, `The download of ${mid} came without an Authorization: Bearer header`);
    }
    if (req.query.hash !== signMediaUrl(mid, ext)) {
      return refuseMedia(res, 404, notFound, `The download URL of ${mid} is not one the emulator issued`);
    }
    if (Number(ext) * 1000 < Date.now()) {
      return refuseMedia(res, 404, notFound, `The download URL of ${mid} has expired (get a new one from GET /{media-id})`);
    }
  }

  const info = mediaStore.get(mid);
  if (!info) return res.status(404).json(notFound);
  res.set({
    "Content-Type": info.mimeType,
    "Content-Disposition": contentDisposition("attachment", info.fileName),
    "X-Content-Type-Options": "nosniff",
  });
  res.sendFile(info.file, { root: cfg.mediaDir }, (err) => {
    if (err && !res.headersSent) res.status(err.status || 500).json(apiError("Media file unavailable", "InternalServerError", 500));
  });
});

// Forward everything else to the real emulator transparently
proxyApp.use(async (req, res) => {
  try {
    const url = `http://localhost:${INTERNAL_EMULATOR_PORT}${req.originalUrl}`;
    const fetchOptions = {
      method: req.method,
      headers: {
        "content-type": req.headers["content-type"] || "application/json",
        ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
      },
      ...proxySignal(),
    };
    if (req.method !== "GET" && req.method !== "HEAD" && req.body != null) {
      fetchOptions.body = JSON.stringify(req.body);
    }
    const proxyResp = await fetch(url, fetchOptions);
    const contentType = proxyResp.headers.get("content-type") || "";
    res.status(proxyResp.status);
    if (contentType.includes("application/json")) {
      res.json(await proxyResp.json());
    } else {
      res.set("content-type", contentType);
      res.send(await proxyResp.text());
    }
  } catch (err) {
    console.error(`[proxy] Error forwarding ${req.method} ${req.originalUrl}:`, err.message);
    res.status(502).json({ error: "Proxy error", detail: err.message });
  }
});

const proxyServer = createServer(proxyApp);
proxyServer.listen(cfg.emulatorPort, () => {
  console.log(`Proxy running on port ${cfg.emulatorPort} → forwarding to emulator on ${INTERNAL_EMULATOR_PORT}`);
});

// ─── UI server on UI_PORT ───

const uiApp = express();
const uiServer = createServer(uiApp);

// WebSocket server on the UI port
const wss = new WebSocketServer({ server: uiServer });

wss.on("connection", (ws) => {
  clients.add(ws);
  ws.send(
    JSON.stringify({
      type: "config",
      userName: cfg.userName,
      botName: cfg.botName,
      userPhone: cfg.userPhone,
      sessionId: cfg.sessionId,
    })
  );
  ws.on("close", () => clients.delete(ws));
});

uiApp.use(express.json());

// Serve static UI files
uiApp.use(express.static(join(__dirname, "ui")));

// Helper: check if the backend webhook is reachable.
// The health endpoint is derived from the webhook URL's origin, not from a
// fixed webhook path, so backends that mount the receiver elsewhere
// (e.g. /api/webhooks/whatsapp) still pass the check. The configured health
// paths (default /health, /api/health) are tried in order; the first 2xx wins.
const BACKEND_BASE = new URL(cfg.webhookUrl).origin;

async function checkBackendHealth() {
  for (const path of cfg.healthPaths) {
    try {
      const resp = await fetch(`${BACKEND_BASE}${path}`, { signal: AbortSignal.timeout(2000) });
      if (resp.ok) return true;
    } catch {
      // try the next path
    }
  }
  return false;
}

// API: Send text message from UI (calls proxy on EMULATOR_PORT)
uiApp.post("/api/send", async (req, res) => {
  const { message } = req.body;
  if (!message) return res.status(400).json({ error: "message required" });

  const backendUp = await checkBackendHealth();
  if (!backendUp) {
    const msgId = `user_${Date.now()}`;
    const userMsg = { id: msgId, from: "user", msgType: "text", text: message, timestamp: Date.now() };
    broadcast({ type: "user_message", message: userMsg });
    store.save(cfg.sessionId, userMsg);
    broadcast({
      type: "error",
      message: `Backend is not reachable at ${BACKEND_BASE}. Make sure the backend is running.`,
    });
    return res.status(503).json({ error: "Backend not reachable", backendUrl: BACKEND_BASE });
  }

  try {
    const resp = await fetch(
      `http://localhost:${cfg.emulatorPort}/debug/messages/send-text`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from: cfg.userPhone, name: cfg.userName, message }),
      }
    );

    let data;
    const text = await resp.text();
    try { data = JSON.parse(text); } catch { data = { raw: text }; }

    const msgId = data.messageId || `user_${Date.now()}`;
    const userMsg = { id: msgId, from: "user", msgType: "text", text: message, timestamp: Date.now() };
    broadcast({ type: "user_message", message: userMsg });
    store.save(cfg.sessionId, userMsg);

    // Message was accepted by emulator and forwarded to backend — mark as delivered
    setTimeout(() => {
      broadcast({ type: "status", messageId: msgId, status: "delivered", timestamp: Date.now() });
    }, 500);

    res.json(data);
  } catch (err) {
    broadcast({ type: "error", message: `Emulator error: ${err.message}` });
    res.status(500).json({ error: err.message });
  }
});

// Show the user's message at once, as WhatsApp does, then post it to the backend
// webhook in the background: a backend may run its whole turn inside that call.
// Resolves to null once delivered, or to the error (also shown in the chat;
// the bubble then keeps one tick, as with /api/send). `answered` is the UI
// message replied to, if any: the error names it so its buttons can be used again.
function deliverInbound(userMsg, message, answered) {
  broadcast({ type: "user_message", message: userMsg });
  store.save(cfg.sessionId, userMsg);
  return postInbound(message, webhookTarget).then(
    () => {
      broadcast({ type: "status", messageId: userMsg.id, status: "delivered", timestamp: Date.now() });
      return null;
    },
    (err) => {
      console.error(`[webhook] ${err.message}`);
      broadcast({ type: "error", message: err.message, replyTo: answered?.id });
      return err.message;
    }
  );
}

// A button, list or Flow answer to the business message `answered`
function sendReply(userMsg, interactive, answered) {
  const message = inboundInteractive({
    id: userMsg.id,
    from: USER_WA_ID,
    displayPhoneNumber: webhookTarget.displayPhoneNumber,
    contextId: answered?.wamid,
    interactive,
    timestamp: userMsg.timestamp,
  });
  return deliverInbound(userMsg, message, answered);
}

// API: Send a file from UI, one message per file. Multipart: `file`, and
// optionally `kind` (image | video | audio | document | sticker; by default
// what the file's type says), `caption` (image, video, document) and
// `voice=true` (audio recorded as a voice message). The file is stored like
// the bot's, and the backend gets its id to fetch it with GET /{media-id}.
uiApp.post("/api/send-media", async (req, res) => {
  const tooLarge = `File size exceeds ${MEDIA_LIMIT_MB}MB limit`;
  let form;
  try {
    form = await readMultipart(req, cfg.mediaMaxBytes);
  } catch (err) {
    const isSizeError = err instanceof RangeError || err.cause instanceof RangeError;
    return res.status(isSizeError ? 413 : 400).json({ error: isSizeError ? tooLarge : err.message });
  }
  const field = (name) => (typeof form.get(name) === "string" ? form.get(name).trim() : "");

  const part = form.get("file");
  if (!part || typeof part === "string") return res.status(400).json({ error: "file required" });
  if (!part.size) return res.status(400).json({ error: "The file is empty" });
  if (part.size > cfg.mediaMaxBytes) return res.status(413).json({ error: tooLarge });

  const mimeType = resolveMime(part.type, part.name);
  const kind = field("kind") || mediaKind(mimeType);
  if (!MEDIA_KINDS.includes(kind)) {
    return res.status(400).json({ error: `kind must be one of ${MEDIA_KINDS.join(", ")}` });
  }
  if (!kindAccepts(kind, mimeType)) {
    return res.status(400).json({ error: `A ${mimeType} file can't be sent as ${kind === "image" || kind === "audio" ? "an" : "a"} ${kind}` });
  }
  const caption = field("caption");
  if (caption && !CAPTION_KINDS.includes(kind)) {
    return res.status(400).json({ error: `WhatsApp has no caption on ${kind} messages` });
  }
  const voice = kind === "audio" && field("voice") === "true";

  const buffer = Buffer.from(await part.arrayBuffer());
  let info;
  try {
    info = mediaStore.save({ buffer, fileName: part.name, mimeType });
  } catch (err) {
    console.error("[media] Could not store the file:", err.message);
    return res.status(500).json({ error: `Could not store the file: ${err.message}` });
  }
  console.log(`[media] Stored the user's ${voice ? "voice message" : kind} ${info.file} (${info.size} bytes)`);

  const userMsg = {
    id: newWamid(),
    from: "user",
    msgType: kind,
    caption,
    media: { kind, ...describeMedia(info), ...(voice ? { voice } : {}) },
    timestamp: Date.now(),
  };
  // The media object as WhatsApp sends it for each type
  const media = {
    ...(caption ? { caption } : {}),
    ...(kind === "document" ? { filename: info.fileName } : {}),
    // WhatsApp records voice messages as Opus in Ogg and says so
    mime_type: voice && info.mimeType === "audio/ogg" ? "audio/ogg; codecs=opus" : info.mimeType,
    sha256: Buffer.from(info.sha256, "hex").toString("base64"),
    id: info.id,
    ...(kind === "audio" ? { voice } : {}),
    ...(kind === "sticker" ? { animated: isAnimatedWebp(buffer) } : {}),
    url: mediaDownloadUrl(info.id),
  };
  deliverInbound(userMsg, inboundMedia({ id: userMsg.id, from: USER_WA_ID, kind, media, timestamp: userMsg.timestamp }));
  res.json({ messageId: userMsg.id, mediaId: info.id });
});

// API: Answer a button or list message from UI
uiApp.post("/api/send-interactive", (req, res) => {
  const { type, reply_id, reply_title, reply_description, message_id } = req.body;
  if (type !== "button_reply" && type !== "list_reply") {
    return res.status(400).json({ error: 'type must be "button_reply" or "list_reply"' });
  }
  if (!reply_id) return res.status(400).json({ error: "reply_id required" });

  const title = reply_title || reply_id;
  const reply = { id: reply_id, title, ...(type === "list_reply" && reply_description ? { description: reply_description } : {}) };
  const answered = message_id ? store.get(cfg.sessionId, message_id) : null;
  const userMsg = {
    id: newWamid(),
    from: "user",
    msgType: "text",
    text: title,
    interactiveReply: { type, reply_id, reply_title: title },
    timestamp: Date.now(),
  };
  sendReply(userMsg, { type, [type]: reply }, answered);
  res.json({ messageId: userMsg.id });
});

// API: Submit a Flow from UI. `response` is the `complete` payload: an object
// (flow_token added unless it has one) or a string sent as `response_json` verbatim.
uiApp.post("/api/send-flow-reply", (req, res) => {
  const { message_id, response } = req.body;
  const flowMsg = message_id ? store.get(cfg.sessionId, message_id) : null;
  if (!flowMsg?.flow) return res.status(404).json({ error: "Flow message not found" });
  if (flowMsg.flow.completed) return res.status(409).json({ error: "This Flow was already submitted" });

  let responseJson;
  if (typeof response === "string") responseJson = response;
  else if (response && typeof response === "object" && !Array.isArray(response)) {
    responseJson = JSON.stringify({ flow_token: flowMsg.flow.token, ...response });
  } else {
    return res.status(400).json({ error: "response must be an object or a JSON string" });
  }

  const userMsg = {
    id: newWamid(),
    from: "user",
    msgType: "flow_reply",
    text: "Sent",
    flowReply: { messageId: message_id, cta: flowMsg.flow.cta, responseJson },
    timestamp: Date.now(),
  };
  const nfmReply = { name: "flow", body: "Sent", response_json: responseJson };
  const delivery = sendReply(userMsg, { type: "nfm_reply", nfm_reply: nfmReply }, flowMsg);

  // As WhatsApp shows a submitted Flow: the button stays, disabled. Undone if
  // the backend never got the answer, so that it can be sent again.
  const completed = { ...flowMsg, flow: { ...flowMsg.flow, completed: { at: Date.now(), replyId: userMsg.id } } };
  store.update(cfg.sessionId, completed);
  broadcast({ type: "message_update", message: completed });
  delivery.then((error) => {
    if (!error) return;
    try {
      store.update(cfg.sessionId, flowMsg);
    } catch (err) {
      console.error("[store] Could not reopen the Flow:", err.message);
    }
    broadcast({ type: "message_update", message: flowMsg });
  });
  res.json({ messageId: userMsg.id });
});

// API: A Flow's JSON from the file configured for its flow_id. Read at every
// open, so an edited file applies without a restart.
uiApp.get("/api/flows/:flowId", async (req, res) => {
  const file = flowFile(req.params.flowId);
  if (!file) {
    return res.status(404).json({ error: `No Flow JSON configured for "${req.params.flowId}" (add it under flows: in the config)` });
  }
  try {
    res.json(JSON.parse(await readFile(file, "utf8")));
  } catch (err) {
    res.status(500).json({ error: `Could not read ${file}: ${err.message}` });
  }
});

// API: Fetch chat history from local SQLite
uiApp.get("/api/history", (_req, res) => {
  try {
    const messages = store.getHistory(cfg.sessionId);
    res.json({ session_id: cfg.sessionId, messages });
  } catch (err) {
    console.error("[history] Error reading store:", err.message);
    res.json({ session_id: cfg.sessionId, messages: [] });
  }
});

// API: Clear session history
uiApp.delete("/api/history", (_req, res) => {
  store.clearSession(cfg.sessionId);
  res.json({ ok: true });
});

// API: Reset session (clear backend + local SQLite)
uiApp.post("/api/reset-session", async (_req, res) => {
  try {
    if (cfg.resetSessionUrl) {
      const resp = await fetch(cfg.resetSessionUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: cfg.sessionId }),
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) {
        const detail = await resp.text().catch(() => "");
        console.error(`[reset] Backend returned ${resp.status}: ${detail}`);
        return res.status(502).json({ error: "Backend reset failed", status: resp.status });
      }
    } else {
      console.warn("[reset] No resetSessionUrl configured, clearing local only");
    }
    store.clearSession(cfg.sessionId);
    broadcast({ type: "session_reset" });
    res.json({ ok: true });
  } catch (err) {
    console.error("[reset] Error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// API: Serve a stored media file. Types a browser can show safely open inline;
// everything else (HTML, SVG, archives, ...) is sent as a download.
const INLINE_MIME = /^(image\/(jpeg|png|gif|webp)|audio\/|video\/|application\/pdf$|text\/plain$)/;

uiApp.get("/api/media/:id", (req, res) => {
  const info = mediaStore.get(req.params.id);
  if (!info) return res.status(404).json({ error: "Media not found" });

  const inline = INLINE_MIME.test(info.mimeType) && req.query.download === undefined;
  res.set({
    "Content-Type": info.mimeType,
    "Content-Disposition": contentDisposition(inline ? "inline" : "attachment", info.fileName),
    "X-Content-Type-Options": "nosniff",
  });
  res.sendFile(info.file, { root: cfg.mediaDir }, (err) => {
    if (err && !res.headersSent) res.status(err.status || 500).json({ error: "Media file unavailable" });
  });
});

// API: Health check
uiApp.get("/api/health", async (_req, res) => {
  try {
    const emulatorHealth = await fetch(
      `http://localhost:${cfg.emulatorPort}/debug/health`
    ).then((r) => r.ok);
    res.json({ ui: true, emulator: emulatorHealth });
  } catch {
    res.json({ ui: true, emulator: false });
  }
});

// Start UI server
uiServer.listen(cfg.uiPort, () => {
  console.log(`
╔══════════════════════════════════════════════════════════╗
║          WhatsApp Web UI Emulator Running                ║
╠══════════════════════════════════════════════════════════╣
║                                                          ║
║  Web UI:        http://localhost:${String(cfg.uiPort).padEnd(29)}║
║  Emulator API:  http://localhost:${String(cfg.emulatorPort).padEnd(29)}║
║  Phone ID:      ${cfg.phoneNumberId.padEnd(41)}║
║  Session:       ${cfg.sessionId.slice(0, 36).padEnd(41)}║
║                                                          ║
║  Set your bot's env:                                     ║
║  WHATSAPP_API_BASE_URL_OVERRIDE=http://localhost:${cfg.emulatorPort}    ║
║                                                          ║
╚══════════════════════════════════════════════════════════╝
`);
});

function extractBotMessage(body) {
  const timestamp = Date.now();
  const base = {
    id: `bot_${timestamp}_${Math.random().toString(36).slice(2, 8)}`,
    from: "bot",
    timestamp,
  };

  if (body.type === "text" && body.text) {
    return { ...base, msgType: "text", text: body.text.body };
  }

  if (body.type === "interactive" && body.interactive) {
    const interactive = body.interactive;
    const params = interactive.action?.parameters;
    return {
      ...base,
      msgType: "interactive",
      interactiveType: interactive.type,
      body: interactive.body?.text || "",
      header: interactive.header?.text || "",
      footer: interactive.footer?.text || "",
      buttons:
        interactive.type === "button"
          ? (interactive.action?.buttons || []).map((b) => ({
              id: b.reply?.id,
              title: b.reply?.title,
            }))
          : undefined,
      listButton: interactive.action?.button,
      listSections: interactive.action?.sections,
      ctaUrl: params?.url,
      ctaText: params?.display_text,
      // Everything a Flow needs to be opened and answered, even from history
      flow:
        interactive.type === "flow"
          ? {
              id: params?.flow_id ?? params?.flow_name,
              token: params?.flow_token,
              cta: params?.flow_cta,
              action: params?.flow_action || "navigate",
              screen: params?.flow_action_payload?.screen,
              data: params?.flow_action_payload?.data,
              mode: params?.mode || "published",
              messageVersion: params?.flow_message_version,
            }
          : undefined,
    };
  }

  if (body.type === "template" && body.template) {
    return {
      ...base,
      msgType: "template",
      templateName: body.template.name,
      components: body.template.components,
    };
  }

  if (body.type === "image" && body.image) {
    return {
      ...base,
      msgType: "image",
      imageUrl: body.image.link || body.image.id,
      caption: body.image.caption || "",
    };
  }

  if (["video", "audio", "document", "sticker"].includes(body.type) && body[body.type]) {
    return { ...base, msgType: body.type, caption: body[body.type].caption || "" };
  }

  if (body.type === "reaction" && body.reaction) {
    return {
      ...base,
      msgType: "reaction",
      emoji: body.reaction.emoji,
      reactedMessageId: body.reaction.message_id,
    };
  }

  return {
    ...base,
    msgType: "text",
    text: body.text?.body || JSON.stringify(body),
  };
}

// ─── Media ────────────────────────────────────────

const MEDIA_KINDS = ["image", "video", "audio", "document", "sticker"];
const CAPTION_KINDS = ["image", "video", "document"];
const LINK_DOWNLOAD_TIMEOUT_MS = 10_000;
// A media URL is good for 5 minutes on WhatsApp; a new one comes from GET /{media-id}
const MEDIA_URL_TTL_MS = 5 * 60 * 1000;
const mediaUrlSecret = randomBytes(32);

// Same shape as the errors the emulator library returns
function apiError(message, type = "ValidationError", code = 400) {
  return { error: { message, type, code } };
}

// Same shape as the errors of the Graph API itself
function graphError(message, { type = "GraphMethodException", code = 100, subcode } = {}) {
  return {
    error: { message, type, code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: randomBytes(8).toString("base64url") },
  };
}

function hasBearer(req) {
  return /^Bearer\s+\S/i.test(req.headers.authorization || "");
}

// Turn down a media request the way WhatsApp would, and say why where the
// developer looks: the console and the chat.
function refuseMedia(res, status, body, reason) {
  const message = `${reason}. WhatsApp refuses that too; media.strict_download: false in the config allows it here.`;
  console.warn(`[media] ${message}`);
  broadcast({ type: "error", message });
  res.status(status).json(body);
}

function signMediaUrl(id, expires) {
  return createHmac("sha256", mediaUrlSecret).update(`${id}.${expires}`).digest("base64url");
}

// The URL a file is downloaded from, shaped like WhatsApp's and signed with its
// expiry. Its origin is the one the backend just called (`req`), which also
// works from a container or through a tunnel; a webhook has no request to go
// by, so there it is server.public_url or localhost.
function mediaDownloadUrl(id, req) {
  const first = (value) => String(value).split(",")[0].trim();
  const origin =
    cfg.publicUrl ||
    (req
      ? `${first(req.headers["x-forwarded-proto"] || req.protocol)}://${first(req.headers["x-forwarded-host"] || req.headers.host)}`
      : `http://localhost:${cfg.emulatorPort}`);
  const expires = Math.floor((Date.now() + MEDIA_URL_TTL_MS) / 1000);
  return `${origin}/whatsapp_business/attachments/?mid=${id}&ext=${expires}&hash=${signMediaUrl(id, expires)}`;
}

function contentDisposition(type, fileName) {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// Where a bot payload carries a file: the message itself, or the header of an
// interactive / template message. Returns { kind, ref } with ref = { id | link, filename }.
function findMediaRef(body) {
  if (MEDIA_KINDS.includes(body.type) && body[body.type]) {
    return { kind: body.type, ref: body[body.type] };
  }
  const header = body.type === "interactive" ? body.interactive?.header : null;
  if (header && MEDIA_KINDS.includes(header.type) && header[header.type]) {
    return { kind: header.type, ref: header[header.type] };
  }
  if (body.type === "template") {
    const components = body.template?.components;
    for (const comp of Array.isArray(components) ? components : []) {
      if (comp?.type !== "header" || !Array.isArray(comp.parameters)) continue;
      const param = comp.parameters.find((p) => MEDIA_KINDS.includes(p?.type) && p[p.type]);
      if (param) return { kind: param.type, ref: param[param.type] };
    }
  }
  return null;
}

// Hand a file to the internal emulator, which issues the media id it later
// validates `image` messages against. It only accepts JPEG/PNG up to 5MB.
async function registerWithEmulator(version, phoneNumberId, file, authorization) {
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("file", file, file.name);
  const resp = await fetch(
    `http://localhost:${INTERNAL_EMULATOR_PORT}/${version}/${phoneNumberId}/media`,
    {
      method: "POST",
      headers: authorization ? { Authorization: authorization } : {},
      body: form,
      ...proxySignal(),
    }
  );
  let data;
  try { data = await resp.json(); } catch { data = {}; }
  return { ok: resp.ok, status: resp.status, data };
}

// Download a media `link` into local storage, as WhatsApp would fetch it.
async function storeLinkedMedia(ref, body, { version, phoneNumberId, authorization }) {
  const download = await downloadLink(ref.link, {
    maxBytes: cfg.mediaMaxBytes,
    timeoutMs: LINK_DOWNLOAD_TIMEOUT_MS,
  });
  const info = mediaStore.save({
    buffer: download.buffer,
    fileName: ref.filename || download.fileName,
    mimeType: download.mimeType,
  });
  console.log(`[media] Fetched ${ref.link} → ${info.file} (${info.size} bytes)`);

  // The library only takes images by id, so give it this copy to validate
  // against; that lets image-by-link messages succeed like they do on WhatsApp.
  if (body.type === "image") {
    try {
      const file = new File([download.buffer], info.fileName, { type: info.mimeType });
      const upstream = await registerWithEmulator(version, phoneNumberId, file, authorization);
      if (upstream.ok) body.image.id = upstream.data.id;
    } catch (err) {
      console.error(`[media] Could not register ${info.id} with the emulator:`, err.message);
    }
  }
  return info;
}

// Resolve the file a bot message points at (uploaded id or link) to local
// storage and describe it on the UI message as `media`. Never throws: a file
// that can't be resolved is recorded in `media.error` and the message still shows.
async function attachMedia(msg, body, ctx) {
  const found = findMediaRef(body);
  if (!found) return;
  const { kind, ref } = found;

  const media = { kind };
  if (ref.link) media.link = ref.link;
  try {
    let info = ref.id ? mediaStore.get(ref.id) : null;
    if (!info && ref.link) info = await storeLinkedMedia(ref, body, ctx);
    if (info) Object.assign(media, describeMedia(info));
    else media.error = ref.id ? `Media ${ref.id} not found in local storage` : "Message has no media id or link";
  } catch (err) {
    media.error = `Could not fetch ${ref.link}: ${err.message}`;
    console.error(`[media] ${media.error}`);
  }
  if (ref.filename) media.fileName = ref.filename;
  msg.media = media;
}

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  store.close();
  await emulator.stop();
  proxyServer.close();
  uiServer.close();
  process.exit(0);
});
