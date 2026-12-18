// GET /api/gmail  -> subject/from/date for the last 10 Inbox messages
// Header required: Authorization: Bearer <supabase access token>
// Env vars required: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
const { getServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");
const { getGoogleAccessToken } = require("./lib/google");

function response(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers?.authorization, "gmail");
    user = result.user;
    const refreshToken = result.token?.refresh_token;
    if (!refreshToken) return response(401, { error: "Gmail isn't connected yet — hit 'Connect Gmail' in Integrations." });

    const accessToken = await getGoogleAccessToken(refreshToken);
    const params = new URLSearchParams({ maxResults: "10", q: "label:INBOX" });
    const listRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const listData = await listRes.json();
    if (!listRes.ok) {
      const message = listData.error?.message || "Gmail message-list request failed.";
      await logSync(user.id, "gmail", "error", message);
      return response(listRes.status === 401 ? 401 : listRes.status, { error: message });
    }

    const settled = await Promise.allSettled((listData.messages || []).map(async (m) => {
      if (!m?.id) throw new Error("Gmail returned a message without an id.");
      const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const msgData = await msgRes.json();
      if (!msgRes.ok) throw new Error(`Message ${m.id} failed: ${msgData.error?.message || `HTTP ${msgRes.status}`}`);
      const headers = msgData.payload?.headers || [];
      return {
        subject: headers.find(h => h.name?.toLowerCase() === "subject")?.value || "(no subject)",
        from: headers.find(h => h.name?.toLowerCase() === "from")?.value || "",
        date: msgData.internalDate ? new Date(Number(msgData.internalDate)).toISOString() : null
      };
    }));
    const messages = settled.filter(item => item.status === "fulfilled").map(item => item.value);
    const errors = settled.filter(item => item.status === "rejected").map(item => item.reason?.message || "Gmail message request failed.");
    if (errors.length) {
      const message = `${errors.length} Gmail message${errors.length === 1 ? "" : "s"} failed to load.`;
      await logSync(user.id, "gmail", "error", `${message} ${errors.join("; ")}`);
      return response(502, { error: message, messages, errors });
    }

    await logSync(user.id, "gmail", "success", null);
    return response(200, { messages });
  } catch (e) {
    if (user) await logSync(user.id, "gmail", "error", e.message);
    return response(e.statusCode || 502, { error: e.message || "Gmail request failed." });
  }
};
