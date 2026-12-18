// Exchanges a stored Canva refresh token for a short-lived access token.
// Env vars required: CANVA_CLIENT_ID, CANVA_CLIENT_SECRET
//
// Unlike GitHub/Notion, Canva access tokens expire quickly (~4 hours) and
// refresh tokens ROTATE — every refresh returns a new refresh_token that
// must overwrite the old one, or the next refresh will fail.
const { saveServiceToken } = require("./supabaseAdmin");
const refreshInFlight = new Map();

function safeProviderError(data, fallback) {
  if (data && typeof data === "object") return data.code || data.error || fallback;
  return fallback;
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

async function refreshCanvaToken(refreshToken) {
  const basicAuth = Buffer.from(`${process.env.CANVA_CLIENT_ID}:${process.env.CANVA_CLIENT_SECRET}`).toString("base64");
  const res = await fetch("https://api.canva.com/rest/v1/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${basicAuth}`
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken
    })
  });
  const data = await readJson(res);
  if (!res.ok || !data.access_token) {
    const error = new Error(safeProviderError(data, "Canva token refresh failed"));
    error.publicMessage = safeProviderError(data, "Canva token refresh failed");
    error.statusCode = res.ok ? 502 : (res.status >= 400 && res.status < 500 ? 401 : 502);
    throw error;
  }
  return data; // { access_token, refresh_token, expires_in, ... } — refresh_token has rotated
}

// Return a usable access token, refreshing and persisting token rotation when needed.
// `token` is the stored service-token object; the returned value is a string.
async function getCanvaAccessToken(userId, token) {
  if (!token || !token.access_token) throw Object.assign(new Error("Canva isn't connected"), { publicMessage: "Canva isn't connected", statusCode: 400 });
  const expiresAt = token.extra?.expires_at || 0;
  if (Date.now() <= expiresAt - 60000 || !token.refresh_token) return token.access_token;

  const key = `${userId}:${token.refresh_token}`;
  let pending = refreshInFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const refreshed = await refreshCanvaToken(token.refresh_token);
      await saveServiceToken(userId, "canva", {
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token || token.refresh_token,
        extra: { ...(token.extra || {}), expires_at: Date.now() + (refreshed.expires_in || 14400) * 1000 }
      });
      return refreshed.access_token;
    })();
    refreshInFlight.set(key, pending);
    pending.finally(() => refreshInFlight.delete(key)).catch(() => {});
  }
  return pending;
}

module.exports = { refreshCanvaToken, getCanvaAccessToken };
