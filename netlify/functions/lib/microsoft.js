// Exchanges a stored Microsoft refresh token for a short-lived access token.
// Env vars required: MS_CLIENT_ID, MS_CLIENT_SECRET
//
// The optional second argument is intentionally additive so existing callers
// (including chat.js) remain compatible:
//   getMicrosoftAccessToken(refreshToken, { onRefresh(newRefreshToken) })
// Microsoft may rotate refresh tokens. Callers that know the user can persist
// the replacement via onRefresh; callers without a user context can omit it.
const refreshInFlight = new Map();

class MicrosoftError extends Error {
  constructor(message, statusCode = 502, code) {
    super(message);
    this.name = "MicrosoftError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

function providerError(error, description) {
  const text = `${error || ""} ${description || ""}`.toLowerCase();
  if (error === "invalid_client" || /aadsts7000222|client secret|secret.*expired|expired.*secret/.test(text)) {
    return new MicrosoftError("Microsoft integration is unavailable because its application client secret is expired or invalid. An administrator must renew MS_CLIENT_SECRET in the provider configuration, then reconnect Microsoft.", 503, "microsoft_client_configuration");
  }
  if (error === "invalid_grant" || /refresh token|consent|interaction required/.test(text)) {
    return new MicrosoftError("Microsoft authorization has expired or been revoked. Reconnect Microsoft in Integrations.", 401, "microsoft_reconnect_required");
  }
  return new MicrosoftError("Microsoft token refresh failed. Please try again or reconnect Microsoft.", 502, "microsoft_token_refresh_failed");
}

async function refreshMicrosoftToken(refreshToken) {
  if (!process.env.MS_CLIENT_ID || !process.env.MS_CLIENT_SECRET) {
    throw new MicrosoftError("Microsoft integration is not configured. An administrator must set MS_CLIENT_ID and MS_CLIENT_SECRET.", 503, "microsoft_configuration_missing");
  }
  const res = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    // Do not send scope here: Microsoft uses the scopes granted with the
    // refresh token. Re-requesting a broad hardcoded scope can cause failures
    // and must not silently widen permissions.
    body: new URLSearchParams({
      client_id: process.env.MS_CLIENT_ID,
      client_secret: process.env.MS_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    })
  });
  let data = {};
  try { data = await res.json(); } catch { /* handled below */ }
  if (!res.ok || !data.access_token) {
    if (!res.ok && !data.error && res.status >= 500) {
      throw new MicrosoftError("Microsoft token service is temporarily unavailable. Please try again.", 502, "microsoft_token_service_unavailable");
    }
    throw providerError(data.error, data.error_description);
  }
  return data;
}

async function getMicrosoftAccessToken(refreshToken, options = {}) {
  if (!refreshToken) throw new MicrosoftError("Microsoft isn't connected yet — hit Connect Microsoft in Integrations.", 400, "microsoft_not_connected");
  const existing = refreshInFlight.get(refreshToken);
  const refreshPromise = existing || refreshMicrosoftToken(refreshToken);
  if (!existing) {
    refreshInFlight.set(refreshToken, refreshPromise);
    refreshPromise.finally(() => refreshInFlight.delete(refreshToken)).catch(() => {});
  }

  const data = await refreshPromise;
  if (data.refresh_token && data.refresh_token !== refreshToken && typeof options.onRefresh === "function") {
    // Persist only the replacement token; never log or include it in errors.
    await options.onRefresh(data.refresh_token);
  }
  return data.access_token;
}

function microsoftErrorStatus(error) {
  return Number.isInteger(error?.statusCode) ? error.statusCode : 502;
}

module.exports = { getMicrosoftAccessToken, microsoftErrorStatus, MicrosoftError };
