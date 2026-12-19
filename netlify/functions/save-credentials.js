// POST /api/save-credentials  { service: "canvas"|"slack", ...fields }
// Header required: Authorization: Bearer <supabase access token>
//
// The browser never writes directly to integration_tokens (it has no RLS
// policy — see schema.sql). This is the only path secrets take into that
// table, and it always goes through a verified session first.
const { verifyUser, saveServiceToken, upsertConnectedAccount, CORS } = require("./lib/supabaseAdmin");
const { normalizeCanvasDomain } = require("./canvas");

const SCHEMAS = {
  canvas: { access_token: "canvas_token", label: (b) => b.canvas_domain },
  slack:  { access_token: "slack_user_token", label: () => "Slack workspace" },
  tavily: { access_token: "tavily_api_key", label: () => "Tavily Search" }
};

function json(statusCode, value) {
  return { statusCode, headers: CORS, body: JSON.stringify(value) };
}

function isAuthFailure(error) {
  return /not logged in|invalid or expired session/i.test(error?.message || "");
}

function isCanvasDomainFailure(error) {
  return /Canvas domain must|Canvas domain could not be resolved/i.test(error?.message || "");
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  let body;
  try {
    body = JSON.parse(event.body || "");
  } catch {
    return json(400, { error: "Invalid JSON" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "Invalid JSON" });

  const { service } = body;
  if (service === "gemini") return json(400, { error: "Gemini uses the deployment-level GEMINI_API_KEY environment variable, not per-account credentials." });
  const schema = SCHEMAS[service];
  if (!schema) return json(400, { error: "Unknown service." });

  try {
    const user = await verifyUser(event.headers?.authorization);
    const tokenValue = body[schema.access_token];
    if (typeof tokenValue !== "string" || !tokenValue.trim()) {
      return json(400, { error: "Missing token/credential." });
    }
    const normalizedToken = tokenValue.trim();

    let extra = {};
    let accountLabel = schema.label(body) || null;
    if (service === "canvas") {
      const canvasDomain = await normalizeCanvasDomain(body.canvas_domain);
      extra = { canvas_domain: canvasDomain };
      accountLabel = canvasDomain;
    }

    await saveServiceToken(user.id, service, { access_token: normalizedToken, extra });
    await upsertConnectedAccount(user.id, service, {
      status: "connected",
      account_label: accountLabel,
      connected_at: new Date().toISOString(),
      last_sync_at: null,
      last_sync_status: null
    });

    return json(200, { ok: true });
  } catch (e) {
    if (isAuthFailure(e)) return json(401, { error: e.message });
    if (isCanvasDomainFailure(e)) return json(400, { error: e.message });
    return json(503, { error: "Unable to save integration right now." });
  }
};
