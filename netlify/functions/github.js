// GET /api/github?resource=notifications
// GET /api/github?resource=user/repos
// Header required: Authorization: Bearer <supabase access token>
const { getServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");

const ALLOWED_RESOURCES = new Set(["notifications", "user/repos"]);
const RECONNECT_MESSAGE = "GitHub authorization is invalid or revoked. Reconnect GitHub in Integrations and try again.";

function response(statusCode, body) {
  return { statusCode, headers: CORS, body: JSON.stringify(body) };
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function upstreamMessage(data, status) {
  const message = typeof data?.message === "string" ? data.message.trim() : "";
  return (message || `GitHub API request failed (${status}).`).slice(0, 200);
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers?.authorization, "github");
    user = result.user;
    const token = result.token?.access_token;

    if (!token) {
      return response(400, { error: "GitHub isn't connected yet — hit Connect in Integrations." });
    }

    const resource = event.queryStringParameters?.resource || "notifications";
    if (!ALLOWED_RESOURCES.has(resource)) {
      return response(400, { error: "Unsupported GitHub resource. Use notifications or user/repos." });
    }

    const res = await fetch(`https://api.github.com/${resource}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }
    });
    const data = await readJson(res);

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        await logSync(user.id, "github", "error", "GitHub authorization is invalid or revoked");
        return response(401, { error: RECONNECT_MESSAGE });
      }
      const message = upstreamMessage(data, res.status);
      await logSync(user.id, "github", "error", message);
      return response(res.status >= 500 ? 502 : res.status, { error: message });
    }

    if (data === null) {
      await logSync(user.id, "github", "error", "GitHub returned an invalid response");
      return response(502, { error: "GitHub returned an invalid response. Please try again." });
    }

    await logSync(user.id, "github", "success", null);
    return response(200, data);
  } catch (e) {
    if (user) {
      try { await logSync(user.id, "github", "error", "GitHub request failed"); } catch { /* preserve the upstream error response */ }
    }
    const message = e?.message || "";
    if (/invalid or expired session|not logged in|missing session token/i.test(message)) {
      return response(401, { error: message });
    }
    if (/github.*(credential|authorization)|bad credentials/i.test(message)) {
      return response(401, { error: RECONNECT_MESSAGE });
    }
    return response(502, { error: "Unable to reach GitHub. Please try again." });
  }
};
