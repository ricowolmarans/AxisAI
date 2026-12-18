// GET /api/slack?method=conversations.list&types=im
// GET /api/slack?method=conversations.history&channel=D0123456
// Header required: Authorization: Bearer <supabase access token>
//
// Reading personal DMs requires a Slack USER token (xoxp-...) with:
//   - im:read for conversations.list
//   - im:history for conversations.history
const { getServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");

const SLACK_API = "https://slack.com/api";
const MAX_STRING_LENGTH = 2000;

// Deliberately keep this list narrow: this endpoint is a read-only DM proxy.
const ALLOWED_METHODS = new Set(["conversations.list", "conversations.history"]);
const METHOD_PARAMS = {
  "conversations.list": new Set(["types", "cursor", "limit", "exclude_archived", "team_id"]),
  "conversations.history": new Set(["channel", "cursor", "limit", "latest", "oldest", "inclusive"])
};

function json(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: { ...CORS, ...extraHeaders },
    body: JSON.stringify(body)
  };
}

function errorMessage(error) {
  return typeof error === "string" && error.length <= 200 ? error : "Slack request failed.";
}

function getQuery(event) {
  return event?.queryStringParameters || {};
}

function validateString(value, name, required = false) {
  if (required && (typeof value !== "string" || !value.trim())) {
    return `${name} is required.`;
  }
  if (value !== undefined && (typeof value !== "string" || value.length > MAX_STRING_LENGTH)) {
    return `${name} is invalid.`;
  }
  return null;
}

function validateAndBuildParams(method, query) {
  const allowedParams = METHOD_PARAMS[method];
  const params = new URLSearchParams();

  for (const key of Object.keys(query)) {
    if (key === "method") continue;
    if (!allowedParams.has(key)) return { error: `Unsupported parameter: ${key}.` };
    const value = query[key];
    if (Array.isArray(value) || typeof value !== "string") return { error: `${key} is invalid.` };
    const stringError = validateString(value, key);
    if (stringError) return { error: stringError };
    if (value !== "") params.set(key, value);
  }

  if (method === "conversations.list") {
    // This endpoint is specifically for personal DMs and therefore must not
    // be used to broaden the proxy to public/private channels.
    const types = query.types === undefined || query.types === "" ? "im" : query.types;
    if (types !== "im") return { error: "types must be im." };
    params.set("types", "im");
  }

  if (method === "conversations.history") {
    const channelError = validateString(query.channel, "channel", true);
    if (channelError) return { error: channelError };
    if (!/^D[A-Z0-9]+$/i.test(query.channel)) return { error: "channel must be a Slack DM channel ID." };
    params.set("channel", query.channel);
  }

  if (query.limit !== undefined && (!/^[1-9]\d{0,3}$/.test(query.limit) || Number(query.limit) > 1000)) {
    return { error: "limit must be an integer from 1 to 1000." };
  }
  for (const key of ["inclusive", "exclude_archived"]) {
    if (query[key] !== undefined && !["true", "false", "0", "1"].includes(query[key])) {
      return { error: `${key} must be a boolean.` };
    }
  }

  return { params };
}

function slackStatus(error) {
  if (["invalid_auth", "not_authed", "token_revoked"].includes(error)) return 401;
  if (["missing_scope", "account_inactive", "restricted_action"].includes(error)) return 403;
  if (error === "ratelimited") return 429;
  return 400;
}

async function safeLog(userId, status, message) {
  try {
    await logSync(userId, "slack", status, message);
  } catch (_) {
    // Logging must never expose an upstream token or mask the useful response.
  }
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event?.headers?.authorization, "slack");
    user = result.user;
    const token = result.token?.access_token;
    if (!token) return json(400, { error: "Slack isn't set up yet — add your user token (xoxp-...) in Integrations." });

    const query = getQuery(event);
    const method = query.method;
    if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) {
      return json(400, { error: "Unsupported Slack method. Use conversations.list or conversations.history." });
    }

    const validated = validateAndBuildParams(method, query);
    if (validated.error) return json(400, { error: validated.error });

    const url = `${SLACK_API}/${method}?${validated.params.toString()}`;
    let response;
    try {
      response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch (_) {
      await safeLog(user.id, "error", "Slack network request failed");
      return json(502, { error: "Unable to reach Slack right now." });
    }

    let data;
    try {
      data = await response.json();
    } catch (_) {
      await safeLog(user.id, "error", "Slack returned a non-JSON response");
      return json(502, { error: "Slack returned an invalid response." });
    }
    if (!data || typeof data !== "object") {
      await safeLog(user.id, "error", "Slack returned an invalid response");
      return json(502, { error: "Slack returned an invalid response." });
    }

    if (!response.ok) {
      const status = data.error ? slackStatus(data.error) : 502;
      await safeLog(user.id, "error", data.error || `Slack HTTP ${response.status}`);
      return json(status, { error: errorMessage(data.error) }, response.status === 429 ? { "Retry-After": response.headers?.get?.("retry-after") || "" } : {});
    }
    if (data.ok !== true) {
      await safeLog(user.id, "error", data.error || "Slack API request failed");
      return json(slackStatus(data.error), { error: errorMessage(data.error) });
    }

    await safeLog(user.id, "success", null);
    return json(200, data);
  } catch (error) {
    if (user) await safeLog(user.id, "error", "Slack authorization failed");
    return json(401, { error: errorMessage(error?.message) });
  }
};
