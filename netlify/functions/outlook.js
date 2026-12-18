// GET /api/outlook  -> subject/from/date for the 10 most recent inbox messages
// Header required: Authorization: Bearer <Supabase access token>
// Env vars required: MS_CLIENT_ID, MS_CLIENT_SECRET
const { getServiceToken, saveServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");
const { getMicrosoftAccessToken, microsoftErrorStatus } = require("./lib/microsoft");

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers?.authorization, "microsoft");
    user = result.user;
    const refreshToken = result.token.refresh_token;

    if (!refreshToken) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "Microsoft isn't connected yet — hit 'Connect Microsoft' in Integrations." }) };
    }

    const accessToken = await getMicrosoftAccessToken(refreshToken, {
      onRefresh: (replacement) => saveServiceToken(user.id, "microsoft", { refresh_token: replacement })
    });
    const res = await fetch("https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=10&$orderby=receivedDateTime%20desc&$select=subject,from,receivedDateTime", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    let data = {};
    try { data = await res.json(); } catch { /* handled as a generic Graph error */ }

    if (!res.ok) {
      const message = data.error?.message || `Microsoft Outlook returned HTTP ${res.status}.`;
      await logSync(user.id, "microsoft", "error", message);
      return { statusCode: res.status, headers: CORS, body: JSON.stringify({ error: message }) };
    }

    const messages = (data.value || []).map(m => ({
      subject: m.subject || "(no subject)",
      from: m.from?.emailAddress?.address || "",
      date: m.receivedDateTime
    }));

    await logSync(user.id, "microsoft", "success", null);
    return { statusCode: 200, headers: CORS, body: JSON.stringify({ messages }) };
  } catch (e) {
    if (user) await logSync(user.id, "microsoft", "error", e.message);
    return { statusCode: microsoftErrorStatus(e), headers: CORS, body: JSON.stringify({ error: e.message || "Microsoft Outlook request failed." }) };
  }
};
