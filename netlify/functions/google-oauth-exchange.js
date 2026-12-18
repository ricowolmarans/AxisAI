// POST /api/google-oauth-exchange  { code }
// Header required: Authorization: Bearer <supabase access token>
// Env vars required: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
//
// GIS popup authorization-code flow: Google requires redirect_uri to be the
// exact origin that called initCodeClient (no path or trailing slash). The
// origin is allowlisted below before it is used in the token exchange.
const { verifyUser, saveServiceToken, upsertConnectedAccount, logSync, CORS } = require("./lib/supabaseAdmin");

const LOCAL_ORIGINS = new Set([
  "http://localhost:8888", // Netlify dev
  "http://localhost:8787", // Wrangler dev
  "http://127.0.0.1:8888",
  "http://127.0.0.1:8787"
]);
// The user's confirmed production Netlify site; add any other deployment
// origins explicitly through GOOGLE_ALLOWED_ORIGINS.
const KNOWN_APP_ORIGINS = new Set(["https://axisai-rico.netlify.app"]);

function requestHeader(headers, name) {
  if (!headers) return "";
  const wanted = name.toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
  return key ? String(headers[key] || "") : "";
}

function allowedOrigins() {
  const configured = String(process.env.GOOGLE_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return new Set([...LOCAL_ORIGINS, ...KNOWN_APP_ORIGINS, ...configured]);
}

function getCallingOrigin(event) {
  const rawOrigin = requestHeader(event.headers, "origin");
  if (!rawOrigin) throw new Error("Missing browser origin.");
  let origin;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
      throw new Error("Origin must not contain a path, query, or fragment.");
    }
    origin = parsed.origin;
  } catch {
    throw new Error("Invalid browser origin.");
  }
  if (!allowedOrigins().has(origin)) throw new Error("This application origin is not authorized for Gmail connection.");
  return origin;
}

function response(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return response(405, { error: "Method not allowed" });
  if (requestHeader(event.headers, "x-requested-with") !== "XmlHttpRequest") {
    return response(403, { error: "Invalid OAuth request." });
  }

  let origin;
  try {
    origin = getCallingOrigin(event);
  } catch (e) {
    return response(403, { error: e.message });
  }

  let user;
  try {
    user = await verifyUser(requestHeader(event.headers, "authorization"));
  } catch (e) {
    return response(401, { error: e.message });
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return response(400, { error: "Invalid JSON" }); }
  if (typeof body.code !== "string" || !body.code.trim()) return response(400, { error: "Missing code." });

  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID || "",
        client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
        code: body.code,
        grant_type: "authorization_code",
        redirect_uri: origin
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || typeof tokenData.access_token !== "string" || !tokenData.access_token) {
      const detail = tokenData.error_description || tokenData.error || `HTTP ${tokenRes.status}`;
      return response(400, { error: `Google authorization failed: ${detail}` });
    }
    if (typeof tokenData.refresh_token !== "string" || !tokenData.refresh_token) {
      return response(400, { error: "Google did not return a refresh token. Revoke AxisAI at myaccount.google.com/permissions and reconnect Gmail." });
    }

    // gmail.readonly grants access to Gmail's own profile endpoint. Google's
    // generic userinfo endpoint requires separate profile/email scopes.
    const profileRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const profile = await profileRes.json();
    if (!profileRes.ok || typeof profile.emailAddress !== "string" || !profile.emailAddress.includes("@")) {
      const detail = profile.error?.message || `HTTP ${profileRes.status}`;
      return response(502, { error: `Google account verification failed: ${detail}` });
    }

    await saveServiceToken(user.id, "gmail", { refresh_token: tokenData.refresh_token, extra: { email: profile.emailAddress } });
    await upsertConnectedAccount(user.id, "gmail", { status: "connected", account_label: profile.emailAddress, connected_at: new Date().toISOString() });
    await logSync(user.id, "gmail", "success", "Connected via OAuth");
    return response(200, { email: profile.emailAddress });
  } catch (e) {
    await logSync(user.id, "gmail", "error", e.message);
    return response(500, { error: e.message || "Gmail connection failed." });
  }
};

exports._test = { getCallingOrigin, allowedOrigins };
