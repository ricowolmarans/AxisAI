// POST /api/github-oauth-exchange  { code }
// Header required: Authorization: Bearer <supabase access token>
// Env vars required: GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET
//
// GitHub's OAuth Apps need a real redirect (no popup postMessage trick like
// Google's). public/github-callback.html is that redirect target — same
// pattern as public/ms-callback.html. Register it once in your GitHub OAuth
// App settings as <your-site>/github-callback.html.
const { verifyUser, saveServiceToken, upsertConnectedAccount, logSync, CORS } = require("./lib/supabaseAdmin");

const RECONNECT_MESSAGE = "GitHub authorization was rejected, expired, or revoked. Reconnect GitHub in Integrations and try again.";
const GENERIC_UPSTREAM_MESSAGE = "GitHub could not complete the connection. Please try again.";

function response(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return response(405, { error: "Method not allowed" });

  let user;
  try {
    user = await verifyUser(event.headers?.authorization);
  } catch (e) {
    return response(401, { error: e.message || "Not logged in." });
  }

  let body;
  try { body = JSON.parse(event.body || ""); } catch { return response(400, { error: "Invalid JSON" }); }
  if (!body || typeof body.code !== "string" || !body.code.trim()) return response(400, { error: "Missing code." });

  if (!process.env.GITHUB_CLIENT_ID || !process.env.GITHUB_CLIENT_SECRET) {
    return response(500, { error: "GitHub connection is not configured on the server." });
  }

  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code: body.code,
        redirect_uri: process.env.GITHUB_REDIRECT_URI
      })
    });
    const tokenData = await readJson(tokenRes);
    if (!tokenRes.ok || !tokenData || typeof tokenData.access_token !== "string" || !tokenData.access_token) {
      const invalidGrant = tokenData?.error === "bad_verification_code" || tokenData?.error === "incorrect_client_credentials";
      return response(invalidGrant || tokenRes.status === 401 ? 401 : 400, { error: RECONNECT_MESSAGE });
    }

    const profileRes = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/vnd.github+json" }
    });
    const profile = await readJson(profileRes);
    if (!profileRes.ok || !profile || typeof profile.login !== "string" || !profile.login.trim()) {
      if (profileRes.status === 401 || profileRes.status === 403) return response(401, { error: RECONNECT_MESSAGE });
      return response(502, { error: GENERIC_UPSTREAM_MESSAGE });
    }

    const login = profile.login.trim();
    // GitHub OAuth App tokens don't expire — no refresh_token to store.
    await saveServiceToken(user.id, "github", { access_token: tokenData.access_token, extra: { login, scope: tokenData.scope } });
    await upsertConnectedAccount(user.id, "github", { status: "connected", account_label: login, connected_at: new Date().toISOString() });
    await logSync(user.id, "github", "success", "Connected via OAuth");

    return response(200, { email: login });
  } catch (e) {
    return response(502, { error: GENERIC_UPSTREAM_MESSAGE });
  }
};
