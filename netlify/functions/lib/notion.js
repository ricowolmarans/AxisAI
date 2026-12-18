const NOTION_VERSION = "2026-12-01";
const refreshInFlight = new Map();

// Kept compatible with existing callers: returns the current access token or throws.
async function getNotionAccessToken(tokens) {
  const t = tokens.notion;
  if (!t?.access_token) throw new Error("Notion isn't connected.");
  return t.access_token;
}

// Notion documents refresh_token grants and rotates both tokens. Callers must persist
// the returned pair only after this function resolves successfully.
async function performNotionRefresh(refreshToken) {
  if (!refreshToken) throw new Error("Notion refresh token is missing.");
  if (!process.env.NOTION_CLIENT_ID || !process.env.NOTION_CLIENT_SECRET) {
    throw new Error("Notion OAuth credentials are not configured.");
  }

  const basicAuth = Buffer.from(`${process.env.NOTION_CLIENT_ID}:${process.env.NOTION_CLIENT_SECRET}`).toString("base64");
  const response = await fetch("https://api.notion.com/v1/oauth/token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Basic ${basicAuth}`,
      "Notion-Version": NOTION_VERSION
    },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken })
  });

  let data;
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(data.error_description || data.message || data.error || `Notion token refresh failed (HTTP ${response.status}).`);
  }
  return {
    access_token: data.access_token,
    refresh_token: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken,
    extra: Object.fromEntries(Object.entries({
      workspace_id: data.workspace_id,
      workspace_name: data.workspace_name,
      bot_id: data.bot_id,
      owner: data.owner,
      workspace_icon: data.workspace_icon
    }).filter(([, value]) => value !== undefined))
  };
}

async function refreshNotionAccessToken(refreshToken) {
  let pending = refreshInFlight.get(refreshToken);
  if (!pending) {
    pending = performNotionRefresh(refreshToken);
    refreshInFlight.set(refreshToken, pending);
    pending.finally(() => refreshInFlight.delete(refreshToken)).catch(() => {});
  }
  return pending;
}

module.exports = { getNotionAccessToken, refreshNotionAccessToken, NOTION_VERSION };
