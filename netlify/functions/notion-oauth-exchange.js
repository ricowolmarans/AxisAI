// POST /api/notion-oauth-exchange  { code }
// Header required: Authorization: Bearer <supabase access token>
// Env vars required: NOTION_CLIENT_ID, NOTION_CLIENT_SECRET
//
// Notion's token endpoint uses Basic auth (client_id:client_secret).
const { verifyUser, saveServiceToken, upsertConnectedAccount, logSync, CORS } = require("./lib/supabaseAdmin");

const NOTION_VERSION = "2026-12-01";

function providerError(tokenData, status) {
  return tokenData?.error_description || tokenData?.message || tokenData?.error || `Notion token exchange failed (HTTP ${status}).`;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, headers: CORS, body: JSON.stringify({ error: "Method not allowed" }) };

  let user;
  try {
    user = await verifyUser(event.headers.authorization);
  } catch (e) {
    return { statusCode: 401, headers: CORS, body: JSON.stringify({ error: e.message }) };
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "Invalid JSON." }) };
  }
  if (!body.code || typeof body.code !== "string") {
    return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "Missing code." }) };
  }

  try {
    if (!process.env.NOTION_CLIENT_ID || !process.env.NOTION_CLIENT_SECRET) {
      throw new Error("Notion OAuth credentials are not configured.");
    }
    const basicAuth = Buffer.from(`${process.env.NOTION_CLIENT_ID}:${process.env.NOTION_CLIENT_SECRET}`).toString("base64");
    const tokenRes = await fetch("https://api.notion.com/v1/oauth/token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Basic ${basicAuth}`,
        "Notion-Version": NOTION_VERSION
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code: body.code,
        redirect_uri: process.env.NOTION_REDIRECT_URI
      })
    });

    let tokenData;
    try { tokenData = await tokenRes.json(); } catch { tokenData = {}; }
    // Never persist a token from an HTTP error or a malformed provider response.
    if (!tokenRes.ok || !tokenData || typeof tokenData.access_token !== "string" || !tokenData.access_token) {
      const error = providerError(tokenData, tokenRes.status);
      await logSync(user.id, "notion", "error", error);
      return { statusCode: tokenRes.ok ? 502 : tokenRes.status, headers: CORS, body: JSON.stringify({ error }) };
    }

    const workspaceLabel = tokenData.workspace_name || "Notion workspace";
    const tokenFields = {
      access_token: tokenData.access_token,
      extra: {
        workspace_id: tokenData.workspace_id,
        workspace_name: tokenData.workspace_name,
        bot_id: tokenData.bot_id,
        owner: tokenData.owner,
        workspace_icon: tokenData.workspace_icon
      }
    };
    // OAuth refresh tokens are documented and rotate; retain the latest one when supplied.
    if (typeof tokenData.refresh_token === "string" && tokenData.refresh_token) tokenFields.refresh_token = tokenData.refresh_token;

    await saveServiceToken(user.id, "notion", tokenFields);
    await upsertConnectedAccount(user.id, "notion", { status: "connected", account_label: workspaceLabel, connected_at: new Date().toISOString() });
    await logSync(user.id, "notion", "success", "Connected via OAuth");

    return { statusCode: 200, headers: CORS, body: JSON.stringify({ email: workspaceLabel }) };
  } catch (e) {
    if (user) await logSync(user.id, "notion", "error", e.message);
    return { statusCode: 500, headers: CORS, body: JSON.stringify({ error: e.message || "Notion OAuth exchange failed." }) };
  }
};
