// GET /api/tavily — verify the current user's Tavily key with a bounded search.
// The API key is read only through the server-side token store and never returned.
const { getServiceToken, CORS } = require("./lib/supabaseAdmin");

function json(statusCode, value) {
  return { statusCode, headers: CORS, body: JSON.stringify(value) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") return json(405, { error: "Method not allowed" });

  try {
    const { token } = await getServiceToken(event.headers?.authorization, "tavily");
    if (!token?.access_token) return json(400, { error: "Add your Tavily API key in Integrations first." });

    const response = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${token.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "Tavily API connection test", search_depth: "basic", max_results: 1, include_answer: false, include_raw_content: false })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data.detail?.error || data.error || `Tavily returned HTTP ${response.status}.`;
      return json(response.status, { error: String(detail).slice(0, 400) });
    }

    const first = data.results?.[0];
    return json(200, {
      ok: true,
      resultCount: Array.isArray(data.results) ? data.results.length : 0,
      preview: first ? { title: String(first.title || "Untitled").slice(0, 200), url: String(first.url || "").slice(0, 500) } : null
    });
  } catch (error) {
    const message = String(error?.message || "Tavily connection failed.").slice(0, 400);
    const status = /not logged in|invalid or expired session/i.test(message) ? 401 : 500;
    return json(status, { error: message });
  }
};
