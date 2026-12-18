// POST /api/ms-oauth-exchange  { code }
// Header required: Authorization: Bearer <supabase access token>
// Env vars required: MS_CLIENT_ID, MS_CLIENT_SECRET, MS_REDIRECT_URI
//
// Unlike Google, Microsoft's identity platform doesn't support a zero-
// redirect popup trick — it needs a real redirect URI. public/ms-callback.html
// is that URI: a tiny static page on this same site that just relays the
// code back via postMessage and closes itself. One URL to register in Azure
// (your own deployed site + /ms-callback.html), nothing extra to host.
const { verifyUser, saveServiceToken, upsertConnectedAccount, logSync, CORS } = require("./lib/supabaseAdmin");

function response(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

async function readJson(res) {
  try { return await res.json(); } catch { return {}; }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return response(405, { error: "Method not allowed" });

  let user;
  try {
    user = await verifyUser(event.headers.authorization);
  } catch (e) {
    return response(401, { error: e.message });
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch { return response(400, { error: "Invalid JSON" }); }
  if (typeof body.code !== "string" || !body.code.trim()) return response(400, { error: "Missing code." });
  if (!process.env.MS_CLIENT_ID || !process.env.MS_CLIENT_SECRET || !process.env.MS_REDIRECT_URI) {
    return response(503, { error: "Microsoft OAuth is not configured on the server." });
  }

  try {
    const tokenRes = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.MS_CLIENT_ID,
        client_secret: process.env.MS_CLIENT_SECRET,
        code: body.code,
        grant_type: "authorization_code",
        redirect_uri: process.env.MS_REDIRECT_URI,
        scope: "offline_access Mail.Read User.Read Chat.Read Chat.ReadWrite ChannelMessage.Read.All ChannelMessage.Send Team.ReadBasic.All Channel.ReadBasic.All"
      })
    });
    const tokenData = await readJson(tokenRes);
    if (!tokenRes.ok || typeof tokenData.access_token !== "string" || !tokenData.access_token || typeof tokenData.refresh_token !== "string" || !tokenData.refresh_token) {
      const invalidClient = tokenData.error === "invalid_client" || /aadsts7000222|client secret|secret.*expired/i.test(tokenData.error_description || "");
      const invalidGrant = tokenData.error === "invalid_grant" || tokenRes.status === 401;
      return response(invalidClient ? 503 : invalidGrant ? 401 : 400, {
        error: invalidClient ? "Microsoft connection is unavailable because its client secret is expired or invalid. An administrator must renew MS_CLIENT_SECRET in the provider configuration." :
          invalidGrant ? "Microsoft authorization was rejected or expired. Reconnect Microsoft in Integrations." :
          "Microsoft could not complete authorization. Check the registered callback URL and try again."
      });
    }

    const profileRes = await fetch("https://graph.microsoft.com/v1.0/me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const profile = await readJson(profileRes);
    const email = profile.mail || profile.userPrincipalName;
    if (!profileRes.ok || typeof email !== "string" || !email.includes("@")) {
      return response(502, { error: "Microsoft account verification failed. Check the granted profile permissions and try again." });
    }

    await saveServiceToken(user.id, "microsoft", { refresh_token: tokenData.refresh_token, extra: { email } });
    await upsertConnectedAccount(user.id, "microsoft", { status: "connected", account_label: email, connected_at: new Date().toISOString() });
    await logSync(user.id, "microsoft", "success", "Connected via OAuth");

    return response(200, { email });
  } catch (e) {
    if (user) await logSync(user.id, "microsoft", "error", "Microsoft OAuth exchange failed");
    return response(502, { error: "Microsoft connection failed. Please try again." });
  }
};
