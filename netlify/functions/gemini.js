// GET /api/gemini?model=<Gemini model ID> — verify the current user's Gemini key.
// The API key is read only through the server-side token store and never returned.
const { getServiceToken, CORS } = require("./lib/supabaseAdmin");

const DEFAULT_MODEL = "gemini-4-neon";
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function json(statusCode, value) {
  return { statusCode, headers: CORS, body: JSON.stringify(value) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") return json(405, { error: "Method not allowed" });

  try {
    const { token } = await getServiceToken(event.headers?.authorization, "gemini");
    if (!token?.access_token) return json(400, { error: "Add your Gemini API key in Integrations first." });

    const model = event.queryStringParameters?.model || DEFAULT_MODEL;
    if (typeof model !== "string" || !MODEL_ID.test(model)) return json(400, { error: "Invalid Gemini model ID." });

    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": token.access_token },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }],
        generationConfig: { maxOutputTokens: 4 }
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      return json(response.status, { error: data.error?.message || `Gemini returned HTTP ${response.status}.` });
    }

    const reply = (data.candidates?.[0]?.content?.parts || []).map(part => part.text || "").join("").trim();
    return json(200, { ok: true, model, reply: reply || "Gemini returned a response." });
  } catch (error) {
    const message = String(error?.message || "Gemini connection failed.").slice(0, 400);
    const status = /not logged in|invalid or expired session/i.test(message) ? 401 : 500;
    return json(status, { error: message });
  }
};
