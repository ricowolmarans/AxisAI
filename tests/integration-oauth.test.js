const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const USER = { id: "user-oauth-123", email: "owner@example.test" };
const HANDLER_PATHS = {
  google: require.resolve("../netlify/functions/google-oauth-exchange"),
  microsoft: require.resolve("../netlify/functions/ms-oauth-exchange"),
  canva: require.resolve("../netlify/functions/canva-oauth-exchange")
};

function response(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return body; }
  };
}

function loadHandler(provider, calls) {
  const mocks = {
    "./lib/supabaseAdmin": {
      verifyUser: async () => USER,
      saveServiceToken: async (...args) => { calls.saved.push(args); },
      upsertConnectedAccount: async (...args) => { calls.connected.push(args); },
      logSync: async (...args) => { calls.sync.push(args); },
      CORS: { "Content-Type": "application/json" }
    }
  };
  const handlerPath = HANDLER_PATHS[provider];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[handlerPath];
    return require(handlerPath).handler;
  } finally {
    Module._load = originalLoad;
  }
}

function freshCalls() {
  return { saved: [], connected: [], sync: [] };
}

async function withFetch(fetchImpl, callback) {
  const originalFetch = global.fetch;
  global.fetch = fetchImpl;
  try {
    return await callback();
  } finally {
    global.fetch = originalFetch;
  }
}

async function withEnv(values, callback) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function event(body, headers = {}) {
  return {
    httpMethod: "POST",
    headers: { authorization: "Bearer session-token", ...headers },
    body: JSON.stringify(body)
  };
}

function jsonBody(result) {
  return JSON.parse(result.body);
}

test("Google requires an allowed origin and X-Requested-With, and uses the exact origin in token exchange", async () => {
  const calls = freshCalls();
  const handler = loadHandler("google", calls);
  const requests = [];
  await withEnv({ GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret" }, async () => {
    await withFetch(async (url, options = {}) => {
      requests.push({ url, options });
      if (url === "https://oauth2.googleapis.com/token") {
        return response({ access_token: "google-access", refresh_token: "google-refresh" });
      }
      if (url === "https://gmail.googleapis.com/gmail/v1/users/me/profile") {
        return response({ emailAddress: "owner@gmail.test" });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }, async () => {
      const result = await handler(event(
        { code: "google-code" },
        { Origin: "https://axisai-rico.netlify.app", "X-Requested-With": "XmlHttpRequest" }
      ));
      assert.equal(result.statusCode, 200);
      assert.deepEqual(jsonBody(result), { email: "owner@gmail.test" });
    });
  });

  assert.equal(requests.length, 2);
  const tokenRequest = requests[0];
  assert.equal(tokenRequest.url, "https://oauth2.googleapis.com/token");
  assert.equal(tokenRequest.options.method, "POST");
  const tokenBody = new URLSearchParams(tokenRequest.options.body);
  assert.equal(tokenBody.get("redirect_uri"), "https://axisai-rico.netlify.app");
  assert.equal(tokenBody.get("code"), "google-code");
  assert.equal(requests[1].url, "https://gmail.googleapis.com/gmail/v1/users/me/profile");
  assert.equal(requests[1].options.headers.Authorization, "Bearer google-access");
  assert.deepEqual(calls.saved, [[USER.id, "gmail", {
    refresh_token: "google-refresh",
    extra: { email: "owner@gmail.test" }
  }]]);
  assert.deepEqual(calls.connected[0].slice(0, 2), [USER.id, "gmail"]);
});

test("Google rejects disallowed origin or missing request marker and never saves", async () => {
  const cases = [
    { name: "disallowed origin", headers: { Origin: "https://evil.example", "X-Requested-With": "XmlHttpRequest" }, status: 403 },
    { name: "missing X-Requested-With", headers: { Origin: "https://axisai-rico.netlify.app" }, status: 403 }
  ];
  for (const scenario of cases) {
    const calls = freshCalls();
    const handler = loadHandler("google", calls);
    let fetchCount = 0;
    const result = await withFetch(async () => {
      fetchCount += 1;
      throw new Error(`${scenario.name} should not fetch`);
    }, () => handler(event({ code: "google-code" }, scenario.headers)));
    assert.equal(result.statusCode, scenario.status, scenario.name);
    assert.equal(fetchCount, 0, scenario.name);
    assert.equal(calls.saved.length, 0, scenario.name);
  }
});

test("Google validates Gmail profile before saving and does not save after provider failure", async () => {
  const scenarios = [
    { response: response({ error: { message: "profile unavailable" } }, 502), expectedStatus: 502 },
    { response: response({ emailAddress: "not-an-email" }), expectedStatus: 502 }
  ];
  for (const scenario of scenarios) {
    const calls = freshCalls();
    const handler = loadHandler("google", calls);
    const result = await withEnv({ GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret" }, () =>
      withFetch(async url => {
        if (url.endsWith("/token")) return response({ access_token: "google-access", refresh_token: "google-refresh" });
        return scenario.response;
      }, () => handler(event(
        { code: "google-code" },
        { Origin: "http://localhost:8888", "X-Requested-With": "XmlHttpRequest" }
      )))
    );
    assert.equal(result.statusCode, scenario.expectedStatus);
    assert.equal(calls.saved.length, 0);
    assert.equal(calls.connected.length, 0);
  }
});

test("Microsoft reports expired AADSTS7000222 client secret as a configuration error and does not save", async () => {
  const calls = freshCalls();
  const handler = loadHandler("microsoft", calls);
  let tokenRequest;
  const result = await withEnv({
    MS_CLIENT_ID: "ms-client",
    MS_CLIENT_SECRET: "expired-secret",
    MS_REDIRECT_URI: "https://axisai-rico.netlify.app/ms-callback.html"
  }, () => withFetch(async (url, options) => {
    tokenRequest = { url, options };
    return response({ error: "invalid_client", error_description: "AADSTS7000222: The provided client secret keys are expired." }, 400);
  }, () => handler(event({ code: "ms-code" }))));

  assert.equal(result.statusCode, 503);
  assert.match(jsonBody(result).error, /client secret is expired or invalid/i);
  assert.equal(tokenRequest.url, "https://login.microsoftonline.com/common/oauth2/v2.0/token");
  assert.equal(new URLSearchParams(tokenRequest.options.body).get("redirect_uri"), "https://axisai-rico.netlify.app/ms-callback.html");
  assert.equal(calls.saved.length, 0);
  assert.equal(calls.connected.length, 0);
});

test("Canva requires codeVerifier, forwards it in PKCE exchange, validates nested profile, and returns its label", async () => {
  const calls = freshCalls();
  const handler = loadHandler("canva", calls);
  let tokenRequest;
  const result = await withEnv({
    CANVA_CLIENT_ID: "canva-client",
    CANVA_CLIENT_SECRET: "canva-secret",
    CANVA_REDIRECT_URI: "https://axisai-rico.netlify.app/canva-callback.html"
  }, () => withFetch(async (url, options = {}) => {
    if (url.endsWith("/oauth/token")) {
      tokenRequest = { url, options };
      return response({ access_token: "canva-access", refresh_token: "canva-refresh", expires_in: 3600 });
    }
    assert.equal(url, "https://api.canva.com/rest/v1/users/me/profile");
    assert.equal(options.headers.Authorization, "Bearer canva-access");
    return response({ profile: { display_name: "Canva Owner" } });
  }, () => handler(event({ code: "canva-code", codeVerifier: "verifier-123" }))));

  assert.equal(result.statusCode, 200);
  assert.deepEqual(jsonBody(result), { email: "Canva Owner" });
  assert.equal(new URLSearchParams(tokenRequest.options.body).get("code_verifier"), "verifier-123");
  assert.equal(new URLSearchParams(tokenRequest.options.body).get("code"), "canva-code");
  assert.deepEqual(calls.saved[0].slice(0, 2), [USER.id, "canva"]);
  assert.ok(calls.saved[0][2].extra.expires_at >= Date.now() + 3600 * 1000 - 1000);
  assert.ok(calls.saved[0][2].extra.expires_at <= Date.now() + 3600 * 1000);
  assert.equal(calls.connected[0][2].account_label, "Canva Owner");
});

test("Canva rejects missing verifier and invalid nested profile without saving", async () => {
  const missingVerifierCalls = freshCalls();
  const missingVerifierHandler = loadHandler("canva", missingVerifierCalls);
  const missingVerifierResult = await withFetch(async () => {
    throw new Error("missing verifier should not fetch");
  }, () => missingVerifierHandler(event({ code: "canva-code" })));
  assert.equal(missingVerifierResult.statusCode, 400);
  assert.match(jsonBody(missingVerifierResult).error, /codeVerifier/);
  assert.equal(missingVerifierCalls.saved.length, 0);

  const invalidProfileCalls = freshCalls();
  const invalidProfileHandler = loadHandler("canva", invalidProfileCalls);
  const invalidProfileResult = await withEnv({ CANVA_CLIENT_ID: "canva-client", CANVA_CLIENT_SECRET: "canva-secret" }, () =>
    withFetch(async url => {
      if (url.endsWith("/oauth/token")) return response({ access_token: "canva-access", refresh_token: "canva-refresh" });
      return response({ display_name: "flat profile is invalid" });
    }, () => invalidProfileHandler(event({ code: "canva-code", codeVerifier: "verifier-123" })))
  );
  assert.equal(invalidProfileResult.statusCode, 502);
  assert.equal(invalidProfileCalls.saved.length, 0);
  assert.equal(invalidProfileCalls.connected.length, 0);
});
