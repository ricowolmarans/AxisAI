// GET /api/gemini?model=<Gemini model ID> — test the deployment's Gemini key.
// The server-side GEMINI_API_KEY is never returned to the browser.
const { verifyUser, CORS } = require("./lib/supabaseAdmin");

const DEFAULT_MODEL = "gemini-4-neon";
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function json(statusCode, value) {
  return { statusCode, headers: CORS, body: JSON.stringify(value) };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "GET") return json(405, { error: "Method not allowed" });

  try {
    await verifyUser(event.headers?.authorization);
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) return json(503, { error: "GEMINI_API_KEY is not configured for this deployment." });

    const model = event.queryStringParameters?.model || DEFAULT_MODEL;
    if (typeof model !== "string" || !MODEL_ID.test(model)) return json(400, { error: "Invalid Gemini model ID." });

    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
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
