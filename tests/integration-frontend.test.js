const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const { webcrypto } = require("node:crypto");

const TEMPLATE = fs.readFileSync(require.resolve("../index.template.html"), "utf8");
const INLINE_SCRIPTS = [...TEMPLATE.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map(match => match[1])
  .filter(script => script.trim())
  .map(script => script
    .replaceAll('"__SUPABASE_URL__"', '"https://supabase.example.test"')
    .replaceAll('"__SUPABASE_ANON_KEY__"', '"anon-key"')
    .replaceAll('"__GOOGLE_CLIENT_ID__"', '"google-client"')
    .replaceAll('"__MS_CLIENT_ID__"', '"ms-client"')
    .replaceAll('"__GITHUB_CLIENT_ID__"', '"github-client"')
    .replaceAll('"__NOTION_CLIENT_ID__"', '"notion-client"')
    .replaceAll('"__CANVA_CLIENT_ID__"', '"canva-client"'));

function makeElement(id = "") {
  return {
    id,
    value: "",
    textContent: "",
    innerHTML: "",
    className: "",
    style: {},
    dataset: {},
    disabled: false,
    isConnected: true,
    listeners: {},
    addEventListener(type, handler) {
      (this.listeners[type] ||= []).push(handler);
    },
    removeEventListener(type, handler) {
      this.listeners[type] = (this.listeners[type] || []).filter(fn => fn !== handler);
    },
    dispatch(type) {
      return Promise.all((this.listeners[type] || []).map(handler => handler({ target: this })));
    },
    click() {
      for (const handler of this.listeners.click || []) handler({ target: this });
    }
  };
}

function makeContext({ fetchImpl = async () => ({ ok: true, status: 200, async json() { return {}; } }), openImpl } = {}) {
  const elements = new Map();
  const statusElements = [];
  let integrationRows = [];
  let profileData = null;
  const profileUpdates = [];
  const ids = [
    "configError", "loginBtn", "signupBtn", "loginScreen", "appShell", "userGreeting",
    "settingsEmail", "modelProvider", "defaultModelSelect", "modelSettingsStatus", "logoutBtn", "hamburger", "sbClose", "overlay", "sidebar", "themeToggle",
    "intList", "chatBody", "chatMessages", "attachPreview", "fileInput", "attachBtn", "chatInput",
    "sendBtn", "newChatBtn", "modelInput", "loginEmail", "loginPassword", "loginNote"
  ];
  for (const id of ids) elements.set(id, makeElement(id));

  const document = {
    body: makeElement("body"),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelectorAll(selector) {
      if (selector === "[data-account-status]") return statusElements;
      if (selector === ".sb-nav-item") return [];
      if (selector === ".screen") return [];
      return [];
    },
    addStatus(service) {
      const el = makeElement(`status-${service}`);
      el.dataset.accountStatus = service;
      statusElements.push(el);
      return el;
    }
  };

  const messageListeners = new Set();
  const intervals = new Set();
  const timeouts = new Set();
  const window = {
    location: { origin: "https://axisai.example.test" },
    supabase: {
      createClient() {
        return {
          auth: {
            onAuthStateChange() {},
            signInWithPassword: async () => ({ error: null }),
            signUp: async () => ({ data: { session: null }, error: null }),
            signOut: async () => ({ error: null })
          },
          from(table) {
            const query = {
              select() { return this; },
              eq() { return this; },
              maybeSingle: async () => ({ data: profileData, error: null }),
              update(payload) {
                profileUpdates.push({ table, payload });
                return { eq: async () => ({ error: null }) };
              },
              then(resolve) { return Promise.resolve({ data: integrationRows, error: null }).then(resolve); }
            };
            return query;
          }
        };
      }
    },
    addEventListener(type, handler) {
      if (type === "message") messageListeners.add(handler);
    },
    removeEventListener(type, handler) {
      if (type === "message") messageListeners.delete(handler);
    },
    open: openImpl || (() => ({ closed: false, location: { href: "about:blank" }, close() { this.closed = true; } }))
  };

  const context = {
    window,
    document,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    crypto: webcrypto,
    btoa: value => Buffer.from(value, "binary").toString("base64"),
    fetch: fetchImpl,
    setInterval(fn) { const token = { fn }; intervals.add(token); return token; },
    clearInterval(token) { intervals.delete(token); },
    setTimeout(fn) { const token = { fn }; timeouts.add(token); return token; },
    clearTimeout(token) { timeouts.delete(token); },
    setImmediate,
    Buffer
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const script of INLINE_SCRIPTS) {
    const harnessScript = script.includes("loadIntegrations")
      ? script.replace(/\n}\s*\/\/ end CONFIG_ERROR guard\s*$/, "\nglobalThis.__frontendTestExports = { loadIntegrations, updateIntegrationLabels, loadAccountAiPreferences, persistAccountAiPreferences };\n} // end CONFIG_ERROR guard")
      : script;
    vm.runInContext(harnessScript, context, { filename: "index.template.html" });
  }

  return {
    context,
    document,
    window,
    elements,
    messageListeners,
    intervals,
    timeouts,
    setIntegrationRows(rows) { integrationRows = rows; },
    setProfileData(data) { profileData = data; },
    profileUpdates,
    tickIntervals() { for (const token of [...intervals]) token.fn(); },
    fireMessage(event) { for (const handler of [...messageListeners]) handler(event); }
  };
}

function oauthArgs(state = "state-123") {
  return { url: { href: "https://provider.example/authorize", state }, name: "provider", source: "provider-oauth" };
}

function acceptedMessage(harness, popup, state, extra = {}) {
  harness.fireMessage({
    origin: harness.window.location.origin,
    source: popup,
    data: { source: "provider-oauth", state, code: "auth-code", ...extra }
  });
}

function assertVmObject(actual, expected) {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
}

test("popupOAuth validates origin/state/source/window and resolves accepted code", async () => {
  const harness = makeContext();
  const popup = { closed: false };
  harness.context.__popup = popup;
  harness.context.__exchangeCalls = [];
  const promise = vm.runInContext(
    `popupOAuth({ ...${JSON.stringify(oauthArgs())}, popupHandle: __popup, exchange: code => { __exchangeCalls.push(code); return Promise.resolve({ email: "owner@example.test" }); } })`,
    harness.context
  );
  harness.fireMessage({ origin: "https://evil.example", source: popup, data: { source: "provider-oauth", state: "state-123", code: "bad" } });
  harness.fireMessage({ origin: harness.window.location.origin, source: popup, data: { source: "provider-oauth", state: "wrong", code: "bad" } });
  harness.fireMessage({ origin: harness.window.location.origin, source: { closed: false }, data: { source: "provider-oauth", state: "state-123", code: "bad" } });
  assert.equal(harness.context.__exchangeCalls.length, 0);
  acceptedMessage(harness, popup, "state-123");
  assertVmObject(await promise, { email: "owner@example.test" });
  assert.deepEqual(harness.context.__exchangeCalls, ["auth-code"]);
  assert.equal(harness.messageListeners.size, 0, "callback cleanup removes message listener");
});

test("popupOAuth accepts provider errors and handles a blocked popup with cleanup", async () => {
  const blocked = makeContext({ openImpl: () => null });
  const blockedResult = await vm.runInContext(
    `popupOAuth({ ...${JSON.stringify(oauthArgs())}, exchange: () => Promise.resolve({}) })`,
    blocked.context
  );
  assert.match(blockedResult.error, /popup was blocked/i);
  assert.equal(blocked.messageListeners.size, 0);

  const providerError = makeContext();
  const popup = { closed: false };
  providerError.context.__popup = popup;
  const promise = vm.runInContext(
    `popupOAuth({ ...${JSON.stringify(oauthArgs())}, popupHandle: __popup, exchange: () => Promise.resolve({}) })`,
    providerError.context
  );
  acceptedMessage(providerError, popup, "state-123", { code: undefined, error: "access_denied" });
  assertVmObject(await promise, { error: "access_denied" });
  assert.equal(providerError.messageListeners.size, 0);
});

test("popupOAuth does not fail when popup closes after callback while exchange is pending", async () => {
  const harness = makeContext();
  const popup = { closed: false };
  harness.context.__popup = popup;
  let resolveExchange;
  harness.context.__exchange = () => new Promise(resolve => { resolveExchange = resolve; });
  const promise = vm.runInContext(
    `popupOAuth({ ...${JSON.stringify(oauthArgs())}, popupHandle: __popup, exchange: __exchange })`,
    harness.context
  );
  acceptedMessage(harness, popup, "state-123");
  await new Promise(resolve => setImmediate(resolve));
  popup.closed = true;
  harness.tickIntervals();
  resolveExchange({ email: "owner@example.test" });
  assertVmObject(await promise, { email: "owner@example.test" });
});

test("Canva includes state and passes codeVerifier into exchangeOAuth", async () => {
  const requests = [];
  const harness = makeContext({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, status: 200, async json() { return { email: "canva@example.test" }; } };
    }
  });
  vm.runInContext("session = { access_token: 'session-token' }", harness.context);
  const popup = { closed: false, location: { href: "about:blank" }, close() { this.closed = true; } };
  harness.window.open = () => popup;
  const flow = vm.runInContext("connectCanva()", harness.context);
  for (let i = 0; i < 200 && popup.location.href === "about:blank"; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
  assert.notEqual(popup.location.href, "about:blank", "Canva authorization URL should be ready");
  const authorizeUrl = new URL(popup.location.href);
  assert.equal(authorizeUrl.searchParams.get("state").length, 64);
  assert.ok(authorizeUrl.searchParams.get("code_challenge"));
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  acceptedMessage(harness, popup, authorizeUrl.searchParams.get("state"), { source: "canva-oauth" });
  const result = await flow;
  assertVmObject(result, { email: "canva@example.test" });
  assert.equal(requests.length, 1);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.code, "auth-code");
  assert.equal(typeof body.codeVerifier, "string");
  assert.ok(body.codeVerifier.length > 20);
  assert.equal(requests[0].options.headers["X-Requested-With"], "XmlHttpRequest");
});

test("integration status labels use textContent and show saved failed and unverified states", () => {
  const harness = makeContext();
  const failed = harness.document.addStatus("canvas");
  const unverified = harness.document.addStatus("slack");
  harness.setIntegrationRows([
    { service: "canvas", status: "connected", account_label: "<img src=x onerror=alert(1)>", last_sync_status: "error" },
    { service: "slack", status: "connected", account_label: "Slack Owner" }
  ]);
  vm.runInContext("session = { user: { id: 'owner-123' } }", harness.context);
  return vm.runInContext("__frontendTestExports.loadIntegrations(false)", harness.context).then(() => {
    assert.equal(failed.textContent, "Saved connection — last check failed — <img src=x onerror=alert(1)>");
    assert.equal(unverified.textContent, "Saved connection — not yet checked — Slack Owner");
    assert.equal(failed.innerHTML, "");
    assert.equal(unverified.innerHTML, "");
  });
});

test("provider and default model are separate saved account preferences, and model defaults are provider-specific", async () => {
  const harness = makeContext();
  harness.setProfileData({
    ai_provider: "gemini",
    ai_models: { groq: "openai/gpt-oss-20b", gemini: "gemini-3.8-flash" }
  });
  vm.runInContext("session = { user: { id: 'owner-123' } }", harness.context);
  await vm.runInContext("__frontendTestExports.loadAccountAiPreferences()", harness.context);
  assert.equal(harness.elements.get("modelProvider").value, "gemini");
  assert.equal(harness.elements.get("defaultModelSelect").value, "gemini-3.8-flash");
  assert.equal(harness.elements.get("modelInput").value, "gemini-3.8-flash");

  harness.elements.get("defaultModelSelect").value = "gemini-helium";
  await harness.elements.get("defaultModelSelect").dispatch("change");
  assertVmObject(harness.profileUpdates.at(-1), {
    table: "profiles",
    payload: { ai_models: { groq: "openai/gpt-oss-20b", gemini: "gemini-helium" } }
  });
  assert.equal(harness.profileUpdates.at(-1).payload.ai_provider, undefined, "saving the model does not overwrite the provider preference");

  harness.elements.get("modelProvider").value = "groq";
  await harness.elements.get("modelProvider").dispatch("change");
  assertVmObject(harness.profileUpdates.at(-1), { table: "profiles", payload: { ai_provider: "groq" } });
  assert.equal(harness.elements.get("defaultModelSelect").value, "openai/gpt-oss-20b", "switching provider restores that provider's saved model");
  assert.equal(harness.elements.get("modelInput").value, "openai/gpt-oss-20b", "the Home model field seeds a new chat from the selected provider default");
});

test("Gemini integration UI uses the deployment environment key instead of a per-account API-key field", () => {
  assert.doesNotMatch(TEMPLATE, /gemini_api_key/);
  assert.match(TEMPLATE, /GEMINI_API_KEY/);
  assert.match(TEMPLATE, /data-test="gemini"/);
});
