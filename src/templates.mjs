import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import { resolve } from "path";
import express from "express";

import { isMediaId } from "./media.mjs";

const DEFAULT_LIMIT = 25;
const SECTION_KEYS = ["file", "items", "require_token"];
const MAX_REPORTED_PROBLEMS = 20;

// Fields a template has and a media object does not: asking for one of them
// tells a template lookup from a media lookup, which share GET /:version/:id.
const TEMPLATE_FIELDS = new Set([
  "name",
  "language",
  "status",
  "category",
  "components",
  "parameter_format",
  "quality_score",
  "rejected_reason",
  "last_updated_time",
]);

/** The `templates:` configuration can't be used; the message says what to fix. */
export class TemplateConfigError extends Error {}

// ─── Configuration ────────────────────────────────

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const isConstant = (value) => typeof value === "string" && /^[A-Z_]+$/.test(value);
const isTextList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");

/** Why `value` can't be an object id, or null. */
function idProblem(value) {
  if (typeof value === "number") return "must be a string: put the id in quotes, since a long id loses digits as a number";
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return "must be a non-empty string of letters, digits, _ or -";
  return null;
}

/** Problems in a component's `example`, which holds one sample value per variable. */
function* exampleProblems(example) {
  if (!isObject(example)) return yield ["", "must be an object"];
  const { body_text, header_text, header_handle } = example;
  if (body_text !== undefined && !(Array.isArray(body_text) && body_text.every(isTextList))) {
    yield [".body_text", 'must be a list of lists of strings, e.g. [["Dana", "10:30"]]'];
  }
  if (header_text !== undefined && !isTextList(header_text)) yield [".header_text", 'must be a list of strings, e.g. ["Dana"]'];
  if (header_handle !== undefined && !isTextList(header_handle)) yield [".header_handle", "must be a list of strings"];
  for (const key of ["body_text_named_params", "header_text_named_params"]) {
    const params = example[key];
    if (params === undefined) continue;
    const valid = Array.isArray(params) && params.every((p) => isObject(p) && isText(p.param_name) && typeof p.example === "string");
    if (!valid) yield [`.${key}`, 'must be a list of {"param_name": "...", "example": "..."}'];
  }
}

function* componentProblems(components) {
  if (!Array.isArray(components) || !components.length) {
    return yield ["", 'must be a non-empty list, e.g. [{"type": "BODY", "text": "Hello {{1}}"}]'];
  }
  const seen = new Set();
  for (const [index, component] of components.entries()) {
    const at = `[${index}]`;
    if (!isObject(component)) {
      yield [at, "must be an object"];
      continue;
    }
    const { type, format, text, buttons, example } = component;
    if (!isConstant(type)) {
      yield [`${at}.type`, "is required, in upper case (HEADER, BODY, FOOTER, BUTTONS)"];
      continue;
    }
    if (seen.has(type)) yield [`${at}.type`, `repeats ${type}: a template has one of each`];
    seen.add(type);

    if (type === "HEADER" && !isText(format)) yield [`${at}.format`, "is required (TEXT, IMAGE, VIDEO, DOCUMENT, LOCATION)"];
    const hasText = type === "BODY" || type === "FOOTER" || (type === "HEADER" && format === "TEXT");
    if (hasText && !isText(text)) yield [`${at}.text`, "must be a non-empty string"];
    if (type === "BUTTONS") {
      const valid = Array.isArray(buttons) && buttons.length && buttons.every((b) => isObject(b) && isText(b.type));
      if (!valid) yield [`${at}.buttons`, "must be a non-empty list of objects with a type (QUICK_REPLY, URL, ...)"];
    }
    if (example != null) {
      for (const [path, problem] of exampleProblems(example)) yield [`${at}.example${path}`, problem];
    }
  }
  if (!seen.has("BODY")) yield ["", "must include a BODY component"];
}

function* templateProblems(template) {
  if (!isObject(template)) return yield ["", "must be an object"];

  const badId = idProblem(template.id);
  if (badId) yield [".id", badId];
  else if (isMediaId(template.id)) yield [".id", "must not start with media_, which names the emulator's media files"];

  for (const key of ["name", "language"]) {
    if (!isText(template[key])) yield [`.${key}`, "must be a non-empty string"];
  }
  for (const [key, sample] of [["status", "APPROVED"], ["category", "UTILITY"]]) {
    if (!isConstant(template[key])) yield [`.${key}`, `is required, in upper case as Graph writes it (e.g. ${sample})`];
  }
  if (!["POSITIONAL", "NAMED"].includes(template.parameter_format)) {
    yield [".parameter_format", 'must be "POSITIONAL" ({{1}}) or "NAMED" ({{first_name}})'];
  }
  for (const [path, problem] of componentProblems(template.components)) yield [`.components${path}`, problem];

  const { quality_score: quality, rejected_reason: reason, last_updated_time: updated } = template;
  if (quality != null && !(isObject(quality) && isText(quality.score))) {
    yield [".quality_score", 'must be an object with a score, e.g. {"score": "GREEN"}'];
  }
  if (reason != null && !isText(reason)) yield [".rejected_reason", 'must be a non-empty string ("NONE" when there is none)'];
  if (updated != null && !isText(updated) && !Number.isFinite(updated)) {
    yield [".last_updated_time", 'must be a time such as "2026-01-02T03:04:05+0000"'];
  }
}

/** The templates of a Graph collection file, `{"data": [...]}`. */
function readCollection(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const why = err.code === "ENOENT" ? "file not found" : err.message;
    throw new TemplateConfigError(`Could not read ${path}: ${why}. Relative paths resolve from the directory the emulator is started in (${process.cwd()}).`);
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new TemplateConfigError(`${path} is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(json?.data)) {
    throw new TemplateConfigError(`${path} must be a Graph collection: {"data": [ ...templates ]}`);
  }
  return json.data;
}

/**
 * The mock templates of the `templates:` section: the Graph collection in
 * `file` (resolved from CWD), then the inline `items`. `overrides` are the
 * environment's values, which win over the section's.
 *
 * Returns null when no templates are configured, and throws a
 * TemplateConfigError listing every problem when they can't be served.
 */
export function loadTemplates(section, { file: fileOverride, requireToken, businessAccountId, phoneNumberId }) {
  if (section != null && !isObject(section)) {
    throw new TemplateConfigError(`templates: must be a map with ${SECTION_KEYS.join(", ")}`);
  }
  const unknown = Object.keys(section ?? {}).filter((key) => !SECTION_KEYS.includes(key));
  if (unknown.length) {
    throw new TemplateConfigError(`templates: unknown key ${unknown.join(", ")} (expected ${SECTION_KEYS.join(", ")})`);
  }

  const file = fileOverride || section?.file;
  const inline = section?.items;
  if (file == null && inline == null) return null;

  if (file != null && !isText(file)) throw new TemplateConfigError("templates.file must be a path to a JSON file");
  if (inline != null && !Array.isArray(inline)) throw new TemplateConfigError("templates.items must be a list of templates");
  if (businessAccountId == null) {
    throw new TemplateConfigError(
      "Templates belong to a business account: set bot.business_account_id (or WHATSAPP_BUSINESS_ACCOUNT_ID) to the id your backend asks for."
    );
  }
  const badAccount = idProblem(businessAccountId);
  if (badAccount) throw new TemplateConfigError(`bot.business_account_id ${badAccount}`);
  if (businessAccountId === String(phoneNumberId)) {
    throw new TemplateConfigError(
      `bot.business_account_id is the same as bot.phone_number_id (${businessAccountId}): they are different objects on WhatsApp and need different ids.`
    );
  }

  const path = file == null ? null : resolve(process.cwd(), file);
  const sources = [];
  if (path) sources.push(...readCollection(path).map((template, i) => ({ template, at: `${path}: data[${i}]` })));
  if (inline) sources.push(...inline.map((template, i) => ({ template, at: `templates.items[${i}]` })));

  const problems = [];
  const ids = new Map([[businessAccountId, "bot.business_account_id"], [String(phoneNumberId), "bot.phone_number_id"]]);
  const localizations = new Map();
  for (const { template, at } of sources) {
    for (const [where, problem] of templateProblems(template)) problems.push(`${at}${where} ${problem}`);
    if (!isObject(template)) continue;

    const { id, name, language } = template;
    if (ids.has(id)) problems.push(`${at}.id "${id}" is already used by ${ids.get(id)}: each language version has its own id`);
    else if (isText(id)) ids.set(id, at);

    const localization = JSON.stringify([name, language]);
    if (localizations.has(localization)) {
      problems.push(`${at} repeats "${name}" in "${language}", already defined by ${localizations.get(localization)}`);
    } else if (isText(name) && isText(language)) localizations.set(localization, at);
  }
  if (problems.length) {
    const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
    if (problems.length > shown.length) shown.push(`... and ${problems.length - shown.length} more`);
    throw new TemplateConfigError(`The configured templates are not valid:\n  - ${shown.join("\n  - ")}`);
  }

  return { businessAccountId, file: path, requireToken, items: sources.map(({ template }) => template) };
}

// ─── Graph reads ──────────────────────────────────

/** A refusal in Graph's own shape, thrown by a route and answered by the router. */
class GraphError extends Error {
  constructor(message, { type = "OAuthException", code = 100, subcode } = {}) {
    super(message);
    this.body = {
      error: { message, type, code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: randomBytes(8).toString("base64url") },
    };
  }
}

function missingObject(id) {
  return new GraphError(
    `Unsupported get request. Object with ID '${id}' does not exist, cannot be loaded due to missing permissions, or does not support this operation. Please read the Graph API documentation at https://developers.facebook.com/docs/graph-api`,
    { type: "GraphMethodException", subcode: 33 }
  );
}

/** One query parameter as text; undefined when absent or empty. */
function param(req, name) {
  const value = req.query[name];
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new GraphError(`(#100) Param ${name} must be given once, as a string`);
  return value;
}

function parseFields(value) {
  if (typeof value !== "string") return null;
  const names = value.split(",").map((name) => name.trim()).filter(Boolean);
  return names.length ? new Set(names) : null;
}

/** The template with only the asked fields, plus `id` as Graph always adds it; whole when none are asked. */
function project(template, fields) {
  if (!fields) return template;
  return Object.fromEntries(Object.entries(template).filter(([key]) => key === "id" || fields.has(key)));
}

// Opaque to the client. Names the last template served, so a page starts at
// the same place whatever the filters or the limit of the next request.
const cursorOf = (template) => Buffer.from(template.id).toString("base64url");

/**
 * Express routes answering the Graph reads of the configured templates from
 * memory. Mount them ahead of any other GET /:version/:id: a request that is
 * not about templates is passed on untouched.
 */
export function templateRoutes({ items, businessAccountId, requireToken }, { phoneNumberId }) {
  const router = express.Router();
  const byId = new Map(items.map((template) => [template.id, template]));

  function checkToken(req) {
    if (!requireToken) return;
    if (/^Bearer\s+\S/i.test(req.headers.authorization || "") || param(req, "access_token")) return;
    console.warn(
      `[templates] GET ${req.path} came without an access token. WhatsApp refuses that too; templates.require_token: false in the config allows it here.`
    );
    throw new GraphError("An access token is required to request this resource.", { code: 104 });
  }

  router.get("/:version(v\\d+\\.\\d+)/:accountId/message_templates", (req, res) => {
    checkToken(req);
    const { accountId } = req.params;
    if (accountId !== businessAccountId) {
      console.warn(`[templates] GET ${req.path}: the configured business account is ${businessAccountId}`);
      throw missingObject(accountId);
    }

    const limitText = param(req, "limit") ?? String(DEFAULT_LIMIT);
    const limit = Number(limitText);
    if (!/^\d+$/.test(limitText) || limit < 1) throw new GraphError("(#100) Param limit must be a positive integer");

    const after = param(req, "after");
    const last = after === undefined ? -1 : items.findIndex((template) => cursorOf(template) === after);
    if (after !== undefined && last === -1) throw new GraphError("(#100) Param after is not a cursor of this collection");

    // `name` finds templates whose name contains it, as on WhatsApp; the rest match exactly
    const name = param(req, "name");
    const exact = ["status", "language", "category"].map((key) => [key, param(req, key)]).filter(([, value]) => value !== undefined);
    const matches = items
      .slice(last + 1)
      .filter((template) => (!name || template.name.includes(name)) && exact.every(([key, value]) => template[key] === value));

    const fields = parseFields(param(req, "fields"));
    const page = matches.slice(0, limit);
    const body = { data: page.map((template) => project(template, fields)) };
    if (matches.length > page.length) {
      const cursor = cursorOf(page.at(-1));
      const next = new URL(req.originalUrl, `${req.protocol}://${req.get("host")}`);
      next.searchParams.set("after", cursor);
      body.paging = { cursors: { after: cursor }, next: next.href };
    }
    res.json(body);
  });

  router.get("/:version(v\\d+\\.\\d+)/:id", (req, res, next) => {
    const { id } = req.params;
    const template = byId.get(id);
    if (!template) {
      const otherObject = isMediaId(id) || id === String(phoneNumberId) || id === businessAccountId;
      const asked = [...(parseFields(req.query.fields) ?? [])];
      if (otherObject || !asked.some((field) => TEMPLATE_FIELDS.has(field))) return next();
    }
    checkToken(req);
    if (!template) throw missingObject(id);
    res.json(project(template, parseFields(param(req, "fields"))));
  });

  router.use((err, _req, res, next) => {
    if (!(err instanceof GraphError)) return next(err);
    res.status(400).json(err.body);
  });

  return router;
}
