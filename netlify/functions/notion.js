// GET /api/notion?query=roadmap   (searches pages/data sources in the connected workspace)
// Header required: Authorization: Bearer <supabase access token>
const { getServiceToken, saveServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");
const { refreshNotionAccessToken, NOTION_VERSION } = require("./lib/notion");

async function notionJson(response) {
  try { return await response.json(); } catch { return {}; }
}

async function searchNotion(token, query) {
  return fetch("https://api.notion.com/v1/search", {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "Notion-Version": NOTION_VERSION
    },
    body: JSON.stringify({ query, page_size: 10 })
  });
}

async function addPageContent(results, token) {
  return Promise.all(results.map(async (result) => {
    if (result.object !== "page" || !result.id) return result;
    const response = await fetch(`https://api.notion.com/v1/blocks/${encodeURIComponent(result.id)}/children?page_size=100`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Notion-Version": NOTION_VERSION }
    });
    const content = await notionJson(response);
    // Keep the search result shape and add content only when the provider returned it.
    return response.ok ? { ...result, content: content.results || [] } : { ...result, content: [] };
  }));
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers.authorization, "notion");
    user = result.user;
    let token = result.token.access_token;

    if (!token) {
      return { statusCode: 400, headers: CORS, body: JSON.stringify({ error: "Notion isn't connected yet — hit Connect in Integrations." }) };
    }

    const query = event.queryStringParameters?.query || "";
    let res = await searchNotion(token, query);
    let data = await notionJson(res);

    // A documented refresh grant is attempted only for an unauthorized access token.
    if (res.status === 401 && result.token.refresh_token) {
      const replacement = await refreshNotionAccessToken(result.token.refresh_token);
      await saveServiceToken(user.id, "notion", { ...replacement, extra: { ...(result.token.extra || {}), ...replacement.extra } });
      token = replacement.access_token;
      res = await searchNotion(token, query);
      data = await notionJson(res);
    }

    if (!res.ok) {
      const message = data.message || data.error_description || data.error || `Notion API error (HTTP ${res.status}).`;
      await logSync(user.id, "notion", "error", message);
      return { statusCode: res.status, headers: CORS, body: JSON.stringify({ error: message }) };
    }

    data.results = await addPageContent(Array.isArray(data.results) ? data.results : [], token);
    await logSync(user.id, "notion", "success", null);
    return { statusCode: 200, headers: CORS, body: JSON.stringify(data) };
  } catch (e) {
    if (user) await logSync(user.id, "notion", "error", e.message);
    return { statusCode: e.message?.includes("Notion") ? 502 : 401, headers: CORS, body: JSON.stringify({ error: e.message || "Notion request failed." }) };
  }
};
