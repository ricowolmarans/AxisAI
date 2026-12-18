// Exchanges a stored long-lived refresh token for a short-lived access token.
// Env vars required: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
async function getGoogleAccessToken(refreshToken) {
  if (typeof refreshToken !== "string" || !refreshToken.trim()) {
    const error = new Error("Gmail is not connected — no refresh token is stored.");
    error.code = "MISSING_REFRESH_TOKEN";
    error.statusCode = 401;
    throw error;
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || "",
      client_secret: process.env.GOOGLE_CLIENT_SECRET || "",
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    })
  });
  const data = await res.json();
  if (!res.ok || typeof data.access_token !== "string" || !data.access_token) {
    const detail = data.error_description || data.error || `HTTP ${res.status}`;
    const error = new Error(`Google token refresh failed: ${detail}`);
    error.code = data.error || "TOKEN_REFRESH_FAILED";
    error.statusCode = res.status === 400 || res.status === 401 ? 401 : 502;
    throw error;
  }
  return data.access_token;
}
module.exports = { getGoogleAccessToken };
