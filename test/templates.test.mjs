import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { TemplateConfigError, loadTemplates } from "../src/templates.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EXAMPLE = join(ROOT, "examples/message-templates.json");
const EXAMPLES = JSON.parse(readFileSync(EXAMPLE, "utf8")).data;
const ACCOUNT = "100000000000001";
const PHONE_ID = "15550000001";
// What a Cloud API client asks for, as one `fields` value
const FIELDS = "id,name,language,status,category,components,parameter_format,quality_score,rejected_reason,last_updated_time";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "wa-templates-")));
const running = new Set();
after(() => {
  for (const child of running) child.kill("SIGKILL");
  rmSync(tmp, { recursive: true, force: true });
});

// ─── A disposable emulator ────────────────────────

function listen(port) {
  return new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(port, () => resolve(server));
  });
}

/** A free port; with `pair`, one whose successor is free too (the internal emulator's). */
async function freePort(pair = false) {
  for (;;) {
    const first = await listen(0);
    const { port } = first.address();
    const second = pair ? await listen(port + 1).catch(() => null) : first;
    if (second && second !== first) second.close();
    await new Promise((done) => first.close(done));
    if (second) return port;
  }
}

/** Run src/server.mjs in its own directory, with nothing inherited from the caller's environment. */
function run(name, { yaml = "", env = {} }) {
  const cwd = mkdtempSync(join(tmp, `${name}-`));
  writeFileSync(join(cwd, "wa-emulator-config.yaml"), typeof yaml === "function" ? yaml(cwd) : yaml);
  const child = spawn(process.execPath, [join(ROOT, "src/server.mjs")], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, WHATSAPP_PHONE_NUMBER_ID: PHONE_ID, ...env },
  });
  running.add(child);
  const state = { child, output: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (state.output += chunk));
  state.exited = new Promise((resolve) => child.once("close", (code) => (running.delete(child), resolve(code))));
  return state;
}

async function start(name, options) {
  // Whatever the emulator posts to the backend lands here, and is counted
  const webhookCalls = [];
  const backend = createServer((req, res) => {
    webhookCalls.push(req.url);
    res.end("{}");
  });
  await new Promise((done) => backend.listen(0, "127.0.0.1", done));
  backend.unref(); // a failed start must not keep the run alive

  const port = await freePort(true);
  const env = {
    UI_PORT: String(await freePort()),
    EMULATOR_PORT: String(port),
    WEBHOOK_URL: `http://127.0.0.1:${backend.address().port}/webhook`,
    ...options.env,
  };
  const state = run(name, { ...options, env });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const up = await fetch(`${base}/debug/health`).then((r) => r.ok, () => false);
    if (up) break;
    if (attempt > 100 || state.child.exitCode !== null) throw new Error(`${name} did not start:\n${state.output}`);
    await new Promise((done) => setTimeout(done, 100));
  }

  const get = async (path, { token = "test-token", ...query } = {}) => {
    const url = new URL(path, base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const resp = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const text = await resp.text();
    const isJson = resp.headers.get("content-type")?.includes("application/json");
    return { status: resp.status, body: isJson ? JSON.parse(text) : text };
  };
  return {
    base,
    webhookCalls,
    get,
    list: (query) => get(`/v24.0/${ACCOUNT}/message_templates`, query),
    output: () => state.output,
    async stop() {
      state.child.kill("SIGINT");
      await state.exited;
      backend.close();
    },
  };
}

function assertMissing({ status, body }, id) {
  assert.equal(status, 400);
  assert.equal(body.error.code, 100);
  assert.equal(body.error.error_subcode, 33);
  assert.equal(body.error.type, "GraphMethodException");
  assert.match(body.error.message, new RegExp(`'${id}' does not exist`));
}

const ids = ({ body }) => body.data.map((template) => template.id);
const idsWhere = (predicate) => EXAMPLES.filter(predicate).map((template) => template.id);

// ─── Graph reads ──────────────────────────────────

describe("with the example templates", () => {
  let wa;
  before(async () => {
    wa = await start("example", {
      yaml: (cwd) => `bot:\n  business_account_id: "${ACCOUNT}"\ntemplates:\n  file: ${JSON.stringify(relative(cwd, EXAMPLE))}\n`,
    });
  });
  after(() => wa?.stop());

  test("lists every template, whole and in file order", async () => {
    const { status, body } = await wa.list({ fields: FIELDS, limit: 100 });
    assert.equal(status, 200);
    assert.deepEqual(body, { data: EXAMPLES });
  });

  test("keeps Hebrew text, positional parameters and examples", async () => {
    const { body } = await wa.list({ language: "he", status: "APPROVED", fields: FIELDS });
    assert.equal(body.data.length, 1);
    const text = body.data[0].components.find((component) => component.type === "BODY");
    assert.equal(text.text, "שלום {{1}}, זוהי תזכורת לתור בתאריך {{2}} בשעה {{3}}.");
    assert.deepEqual(text.example, { body_text: [["דנה", "14/03/2027", "10:30"]] });
  });

  test("filters by status, name, language and category", async () => {
    assert.deepEqual(ids(await wa.list({ status: "APPROVED" })), idsWhere((t) => t.status === "APPROVED"));
    assert.deepEqual(ids(await wa.list({ name: "appointment_reminder" })), idsWhere((t) => t.name === "appointment_reminder"));
    assert.deepEqual(ids(await wa.list({ name: "appointment" })), idsWhere((t) => t.name === "appointment_reminder"));
    assert.deepEqual(ids(await wa.list({ language: "en_US" })), idsWhere((t) => t.language === "en_US"));
    assert.deepEqual(ids(await wa.list({ category: "MARKETING" })), idsWhere((t) => t.category === "MARKETING"));
    assert.deepEqual(ids(await wa.list({ name: "appointment_reminder", language: "he" })), ["900000000000001"]);
  });

  test("answers a filter nothing matches with an empty page", async () => {
    assert.deepEqual((await wa.list({ status: "DISABLED", limit: 100 })).body, { data: [] });
  });

  test("pages by cursor, naming a next page only when there is one", async () => {
    const seen = [];
    let page = await wa.list({ limit: 2, fields: "id,name" });
    for (let requests = 1; ; requests++) {
      seen.push(...ids(page));
      if (!page.body.paging) {
        assert.equal(requests, 3);
        break;
      }
      const { cursors, next } = page.body.paging;
      const url = new URL(next);
      assert.equal(url.origin, wa.base);
      assert.equal(url.searchParams.get("after"), cursors.after);
      const followed = await wa.get(next);
      page = await wa.list({ limit: 2, fields: "id,name", after: cursors.after });
      assert.deepEqual(followed, page);
    }
    assert.deepEqual(seen, idsWhere(() => true));
  });

  test("ends without a next page when the last one is full", async () => {
    const approved = idsWhere((t) => t.status === "APPROVED");
    const first = await wa.list({ status: "APPROVED", limit: approved.length - 1 });
    assert.ok(first.body.paging.next);
    const last = await wa.list({ status: "APPROVED", limit: 1, after: first.body.paging.cursors.after });
    assert.deepEqual(ids(last), approved.slice(-1));
    assert.equal(last.body.paging, undefined);
  });

  test("refuses a bad limit, cursor or repeated parameter", async () => {
    for (const query of ["limit=0", "limit=x", "after=nope", "status=APPROVED&status=PAUSED"]) {
      const { status, body } = await wa.get(`/v24.0/${ACCOUNT}/message_templates?${query}`);
      assert.equal(status, 400, query);
      assert.equal(body.error.code, 100, query);
      assert.equal(body.error.error_subcode, undefined, query);
    }
  });

  test("returns only the asked fields, always with the id", async () => {
    const { body } = await wa.list({ fields: "name,status", limit: 1 });
    assert.deepEqual(body.data, [{ id: "900000000000001", name: "appointment_reminder", status: "APPROVED" }]);
  });

  test("gets each template exactly as the list has it", async () => {
    const listed = (await wa.list({ fields: FIELDS, limit: 100 })).body.data;
    for (const template of listed) {
      const { status, body } = await wa.get(`/v24.0/${template.id}`, { fields: FIELDS });
      assert.equal(status, 200);
      assert.deepEqual(body, template);
    }
    assert.deepEqual((await wa.get("/v24.0/900000000000001")).body, EXAMPLES[0]);
  });

  test("answers an unknown template id with Graph's missing-object error", async () => {
    assertMissing(await wa.get("/v24.0/999999999999999", { fields: FIELDS }), "999999999999999");
  });

  test("answers only for the configured business account", async () => {
    for (const other of ["100000000000002", PHONE_ID]) {
      assertMissing(await wa.get(`/v24.0/${other}/message_templates`, { fields: FIELDS }), other);
    }
  });

  test("asks for an access token, in the header or the query", async () => {
    for (const path of [`/v24.0/${ACCOUNT}/message_templates`, "/v24.0/900000000000001"]) {
      const refused = await wa.get(path, { token: null });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error.code, 104);
      assert.equal((await wa.get(path, { token: null, access_token: "test-token" })).status, 200);
    }
    assert.match(wa.output(), /templates\.require_token: false/);
  });

  test("posts nothing to the backend webhook", () => {
    assert.deepEqual(wa.webhookCalls, []);
  });
});

// ─── The routes around them ───────────────────────

describe("other routes", () => {
  let plain, mocked;
  before(async () => {
    [plain, mocked] = await Promise.all([
      start("plain", {}),
      start("mocked", { env: { TEMPLATES_FILE: EXAMPLE, WHATSAPP_BUSINESS_ACCOUNT_ID: ACCOUNT } }),
    ]);
  });
  after(() => Promise.all([plain?.stop(), mocked?.stop()]));

  // Ids, URLs and trace ids differ between two instances
  const comparable = ({ status, body }, id) => ({
    status,
    body: JSON.parse(JSON.stringify(body).replaceAll(id, "ID").replace(/"(url|fbtrace_id)":"[^"]*"/g, '"$1":"-"')),
  });

  async function upload(wa) {
    const form = new FormData();
    form.set("messaging_product", "whatsapp");
    form.set("type", "application/pdf");
    form.set("file", new File(["%PDF-1.4 test"], "file.pdf", { type: "application/pdf" }));
    const resp = await fetch(`${wa.base}/v24.0/${PHONE_ID}/media`, {
      method: "POST",
      headers: { Authorization: "Bearer test-token" },
      body: form,
    });
    assert.equal(resp.status, 200);
    return (await resp.json()).id;
  }

  test("media uploads and lookups answer the same with and without templates", async () => {
    const [plainId, mockedId] = await Promise.all([upload(plain), upload(mocked)]);
    assert.match(mockedId, /^media_/);
    const queries = [{}, { phone_number_id: PHONE_ID }, { fields: "url,mime_type" }, { fields: FIELDS }, { token: null }];
    for (const query of queries) {
      assert.deepEqual(
        comparable(await mocked.get(`/v24.0/${mockedId}`, query), mockedId),
        comparable(await plain.get(`/v24.0/${plainId}`, query), plainId),
        JSON.stringify(query)
      );
    }
    const unknown = "media_unknown";
    assert.deepEqual(comparable(await mocked.get(`/v24.0/${unknown}`), unknown), comparable(await plain.get(`/v24.0/${unknown}`), unknown));
  });

  test("lookups that name no template field are left to the media route", async () => {
    for (const query of [{}, { fields: "url,mime_type,sha256" }]) {
      const id = "999999999999999";
      assert.deepEqual(comparable(await mocked.get(`/v24.0/${id}`, query), id), comparable(await plain.get(`/v24.0/${id}`, query), id));
    }
  });

  test("messages still go through, and health still answers", async () => {
    for (const wa of [plain, mocked]) {
      assert.deepEqual(await wa.get("/debug/health"), { status: 200, body: { status: "ok" } });
      const resp = await fetch(`${wa.base}/v24.0/${PHONE_ID}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify({ messaging_product: "whatsapp", to: "15550000002", type: "text", text: { body: "hi" } }),
      });
      assert.equal(resp.status, 200);
      assert.ok((await resp.json()).messages[0].id);
    }
  });

  test("without configuration, template reads are forwarded as before", async () => {
    assert.doesNotMatch(plain.output(), /\[templates\]/);
    for (const path of [`/v24.0/${ACCOUNT}/message_templates`, "/v24.0/900000000000001"]) {
      const { status, body } = await plain.get(path);
      assert.ok(status >= 400);
      assert.equal(body.data, undefined);
    }
  });
});

// ─── Configuration ────────────────────────────────

describe("configuration", () => {
  const valid = {
    id: "1",
    name: "hello",
    language: "en_US",
    status: "APPROVED",
    category: "UTILITY",
    parameter_format: "POSITIONAL",
    components: [{ type: "BODY", text: "Hello" }],
  };
  const load = (section, overrides = {}) =>
    loadTemplates(section, { requireToken: true, businessAccountId: ACCOUNT, phoneNumberId: PHONE_ID, ...overrides });
  const refuses = (section, message, overrides) =>
    assert.throws(
      () => load(section, overrides),
      (err) => {
        assert.ok(err instanceof TemplateConfigError, err.stack);
        assert.match(err.message, message);
        return true;
      }
    );
  const file = (name, content) => {
    const path = join(tmp, name);
    writeFileSync(path, content);
    return path;
  };

  test("is optional", () => {
    for (const section of [undefined, null, {}, { require_token: false }]) {
      assert.equal(load(section, { businessAccountId: undefined }), null);
    }
  });

  test("takes a file, inline items or both, and an empty collection", () => {
    assert.deepEqual(load({ file: EXAMPLE }).items, EXAMPLES);
    assert.deepEqual(load({ items: [valid] }).items, [valid]);
    assert.deepEqual(load({ file: EXAMPLE, items: [valid] }).items, [...EXAMPLES, valid]);
    assert.deepEqual(load({ items: [] }).items, []);
  });

  test("the environment's file wins over the section's", () => {
    const other = file("other.json", JSON.stringify({ data: [valid] }));
    assert.deepEqual(load({ file: EXAMPLE }, { file: other }).items, [valid]);
  });

  test("names the file and the mistake", () => {
    refuses({ file: "no/such.json" }, /no\/such\.json: file not found.*directory the emulator is started in/);
    refuses({ file: file("broken.json", "{") }, /broken\.json is not valid JSON/);
    refuses({ file: file("list.json", "[]") }, /list\.json must be a Graph collection: \{"data"/);
    refuses({ file: file("bad.json", JSON.stringify({ data: [valid, { ...valid, id: 2, language: "he" }] })) }, /bad\.json: data\[1\]\.id must be a string/);
    refuses({ path: "x.json" }, /unknown key path \(expected file, items, require_token\)/);
    refuses("x.json", /must be a map/);
    refuses({ items: {} }, /templates\.items must be a list/);
  });

  test("needs a business account id of its own", () => {
    refuses({ items: [valid] }, /set bot\.business_account_id/, { businessAccountId: undefined });
    refuses({ items: [valid] }, /bot\.business_account_id must be a string/, { businessAccountId: 100000000000001 });
    refuses({ items: [valid] }, /same as bot\.phone_number_id/, { businessAccountId: PHONE_ID });
  });

  test("checks ids, localizations, required fields and components", () => {
    const cases = [
      [{ id: 12 }, /items\[0\]\.id must be a string/],
      [{ id: "" }, /\.id must be a non-empty string/],
      [{ id: "media_1" }, /\.id must not start with media_/],
      [{ id: PHONE_ID }, /already used by bot\.phone_number_id/],
      [{ name: undefined }, /\.name must be a non-empty string/],
      [{ language: 5 }, /\.language must be a non-empty string/],
      [{ status: "approved" }, /\.status is required, in upper case/],
      [{ category: undefined }, /\.category is required/],
      [{ parameter_format: undefined }, /\.parameter_format must be "POSITIONAL"/],
      [{ components: [] }, /\.components must be a non-empty list/],
      [{ components: ["BODY"] }, /\.components\[0\] must be an object/],
      [{ components: [{ text: "x" }] }, /\.components\[0\]\.type is required/],
      [{ components: [{ type: "FOOTER", text: "x" }] }, /\.components must include a BODY/],
      [{ components: [{ type: "BODY" }] }, /\.components\[0\]\.text must be a non-empty string/],
      [{ components: [valid.components[0], valid.components[0]] }, /\.components\[1\]\.type repeats BODY/],
      [{ components: [valid.components[0], { type: "HEADER" }] }, /\.components\[1\]\.format is required/],
      [{ components: [valid.components[0], { type: "BUTTONS", buttons: [{}] }] }, /\.components\[1\]\.buttons must be/],
      [{ components: [{ type: "BODY", text: "{{1}}", example: { body_text: ["Dana"] } }] }, /\.example\.body_text must be a list of lists/],
      [{ quality_score: "GREEN" }, /\.quality_score must be an object/],
    ];
    for (const [change, message] of cases) refuses({ items: [{ ...valid, ...change }] }, message);

    refuses({ items: [valid, { ...valid, language: "he" }] }, /items\[1\]\.id "1" is already used by templates\.items\[0\]/);
    refuses({ items: [valid, { ...valid, id: "2" }] }, /items\[1\] repeats "hello" in "en_US"/);
  });

  test("reports every problem at once", () => {
    refuses({ items: [{ ...valid, id: 1, name: "" }, { ...valid, status: "" }] }, /items\[0\]\.id[^]*items\[0\]\.name[^]*items\[1\]\.status/);
  });

  test("stops the emulator with the reason, before it opens a port or a database", async () => {
    const state = run("malformed", { yaml: "bot:\n  business_account_id: 100000000000001\ntemplates:\n  items: []\n" });
    assert.equal(await state.exited, 1);
    assert.match(state.output, /\[templates\] bot\.business_account_id must be a string: put the id in quotes/);
    assert.doesNotMatch(state.output, /running on|at loadConfig/);
  });

  test("the environment overrides the YAML; the token check can be turned off", async () => {
    const other = file("env.json", JSON.stringify({ data: [valid] }));
    const wa = await start("overrides", {
      yaml: 'bot:\n  business_account_id: "1"\ntemplates:\n  file: "missing.json"\n  require_token: true\n',
      env: { TEMPLATES_FILE: other, WHATSAPP_BUSINESS_ACCOUNT_ID: ACCOUNT, TEMPLATES_REQUIRE_TOKEN: "false" },
    });
    try {
      assert.deepEqual((await wa.list({ token: null })).body, { data: [valid] });
    } finally {
      await wa.stop();
    }
  });
});
