// GET /api/canva  (profile check / test connection)
// Header required: Authorization: Bearer <supabase access token>
// Handles refreshing the access token if it's expired — Canva tokens only
// last ~4 hours, unlike GitHub/Notion's non-expiring ones.
const { getServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");
const { getCanvaAccessToken } = require("./lib/canva");

const CANVA_PROFILE_URL = "https://api.canva.com/rest/v1/users/me/profile";

function providerError(data, fallback) {
  if (data && typeof data === "object") return data.message || data.error_description || data.error || data.code || fallback;
  return fallback;
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers.authorization, "canva");
    user = result.user;
    const accessToken = await getCanvaAccessToken(user.id, result.token);

    const res = await fetch(CANVA_PROFILE_URL, {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await readJson(res);
    const label = data.profile?.display_name;
    const validProfile = typeof label === "string" && label.trim().length > 0;

    if (!res.ok || !validProfile) {
      const message = providerError(data, "Canva profile validation failed");
      await logSync(user.id, "canva", "error", message).catch(() => {});
      return { statusCode: res.ok ? 502 : res.status, headers: CORS, body: JSON.stringify({ error: message }) };
    }

    await logSync(user.id, "canva", "success", null);
    return { statusCode: 200, headers: CORS, body: JSON.stringify(data) };
  } catch (e) {
    if (user) await logSync(user.id, "canva", "error", e.publicMessage || "Canva connection check failed").catch(() => {});
    return { statusCode: e.statusCode || 401, headers: CORS, body: JSON.stringify({ error: e.publicMessage || "Canva connection check failed" }) };
  }
};
