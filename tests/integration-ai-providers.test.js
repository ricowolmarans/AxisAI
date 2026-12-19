const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const SAVE_PATH = require.resolve("../netlify/functions/save-credentials");
const GEMINI_PATH = require.resolve("../netlify/functions/gemini");
const TAVILY_PATH = require.resolve("../netlify/functions/tavily");
const UPLOAD_FINALIZE_PATH = require.resolve("../netlify/functions/upload-file-finalize");
const USER = { id: "owner-123", email: "owner@example.test" };

function loadHandler(path, supabaseMock) {
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === "./lib/supabaseAdmin") return supabaseMock;
    if (request === "./canvas") return { normalizeCanvasDomain: async value => value };
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[path];
  try { return require(path).handler; }
  finally { Module._load = originalLoad; }
}

function event(method, body = {}, queryStringParameters = {}) {
  return {
    httpMethod: method,
    headers: { authorization: "Bearer session-token" },
    body: JSON.stringify(body),
    queryStringParameters
  };
}

test("Tavily credentials are saved under the authenticated owner and Gemini account-key submissions are rejected", async () => {
  const saved = [];
  const connected = [];
  const supabaseMock = {
    CORS: {},
    verifyUser: async authorization => {
      assert.equal(authorization, "Bearer session-token");
      return USER;
    },
    saveServiceToken: async (userId, service, token) => saved.push({ userId, service, token }),
    upsertConnectedAccount: async (userId, service, account) => connected.push({ userId, service, account })
  };
  const handler = loadHandler(SAVE_PATH, supabaseMock);
  for (const [service, field, pastedKey, expectedKey, label] of [
    ["tavily", "tavily_api_key", "\ttavily-test-key  ", "tavily-test-key", "Tavily Search"]
  ]) {
    const result = await handler(event("POST", { service, [field]: pastedKey }));
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.includes(expectedKey), false);
    assert.deepEqual(saved.at(-1), { userId: USER.id, service, token: { access_token: expectedKey, extra: {} } });
    assert.equal(connected.at(-1).userId, USER.id);
    assert.equal(connected.at(-1).service, service);
    assert.equal(connected.at(-1).account.account_label, label);
  }
  const rejected = await handler(event("POST", { service: "gemini", gemini_api_key: "ignored-account-key" }));
  assert.equal(rejected.statusCode, 400);
  assert.match(JSON.parse(rejected.body).error, /GEMINI_API_KEY.*not per-account credentials/);
  assert.equal(saved.length, 1);
  assert.equal(connected.length, 1);
});

test("Gemini connection test uses GEMINI_API_KEY from the deployment environment and returns only test status", async () => {
  const requests = [];
  const supabaseMock = {
    CORS: {},
    verifyUser: async authorization => {
      assert.equal(authorization, "Bearer session-token");
      return USER;
    }
  };
  const handler = loadHandler(GEMINI_PATH, supabaseMock);
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "gemini-test-key";
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, async json() { return { candidates: [{ content: { parts: [{ text: "OK" }] } }] }; } };
  };
  try {
    const result = await handler(event("GET", {}, { model: "gemini-4-neon" }));
    assert.equal(result.statusCode, 200);
    assert.deepEqual(JSON.parse(result.body), { ok: true, model: "gemini-4-neon", reply: "OK" });
    assert.match(requests[0].url, /models\/gemini-4-neon:generateContent$/);
    assert.equal(requests[0].options.headers["x-goog-api-key"], "gemini-test-key");
    assert.equal(result.body.includes("gemini-test-key"), false);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("Gemini connection test reports missing deployment configuration without making a provider request", async () => {
  const supabaseMock = { CORS: {}, verifyUser: async () => USER };
  const handler = loadHandler(GEMINI_PATH, supabaseMock);
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  let requestCount = 0;
  delete process.env.GEMINI_API_KEY;
  global.fetch = async () => { requestCount += 1; throw new Error("must not call Gemini"); };
  try {
    const result = await handler(event("GET"));
    assert.equal(result.statusCode, 503);
    assert.match(JSON.parse(result.body).error, /GEMINI_API_KEY/);
    assert.equal(requestCount, 0);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("Tavily connection test makes one bounded basic search with the saved bearer key", async () => {
  const requests = [];
  const supabaseMock = {
    CORS: {},
    getServiceToken: async (_authorization, service) => {
      assert.equal(service, "tavily");
      return { token: { access_token: "tavily-test-key" } };
    }
  };
  const handler = loadHandler(TAVILY_PATH, supabaseMock);
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, status: 200, async json() { return { results: [{ title: "Connection check", url: "https://example.test" }] }; } };
  };
  try {
    const result = await handler(event("GET"));
    assert.equal(result.statusCode, 200);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.tavily.com/search");
    assert.equal(requests[0].options.headers.Authorization, "Bearer tavily-test-key");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      query: "Tavily API connection test", search_depth: "basic", max_results: 1,
      include_answer: false, include_raw_content: false
    });
    assert.equal(result.body.includes("tavily-test-key"), false);
  } finally { global.fetch = originalFetch; }
});

test("image upload finalization records server-reported size and rejects oversized uploads despite a small client claim", async () => {
  const storagePath = `${USER.id}/1700000000000-photo.png`;
  const inserted = [];
  let storedSize = 3;
  const supabaseMock = {
    CORS: {},
    verifyUser: async () => USER,
    supabaseAdmin: {
      storage: { from: () => ({ list: async () => ({ data: [{ name: "1700000000000-photo.png", id: "storage-object", metadata: { size: storedSize, mimetype: "image/png" } }], error: null }) }) },
      from: table => ({
        insert(row) {
          assert.equal(table, "uploaded_files");
          inserted.push(row);
          return { select() { return this; }, single: async () => ({ data: { id: "file-row" }, error: null }) };
        }
      })
    }
  };
  const handler = loadHandler(UPLOAD_FINALIZE_PATH, supabaseMock);
  const requestBody = { storagePath, filename: "photo.png", mimeType: "image/png", size: 1 };

  const accepted = await handler(event("POST", requestBody));
  assert.equal(accepted.statusCode, 200);
  assert.equal(inserted[0].size_bytes, 3, "stored metadata, not the client's size claim, is recorded");

  storedSize = 20 * 1024 * 1024 + 1;
  const rejected = await handler(event("POST", requestBody));
  assert.equal(rejected.statusCode, 413);
  assert.equal(inserted.length, 1, "oversized image metadata is rejected before database insertion");
});
