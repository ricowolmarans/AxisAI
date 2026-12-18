// GET /api/canvas?resource=users/self
// Header required: Authorization: Bearer <supabase access token>
const { getServiceToken, logSync, CORS } = require("./lib/supabaseAdmin");

const ALLOWED_RESOURCES = new Set(["users/self"]);
const PUBLIC_ADDRESS_ERROR = "Canvas domain must resolve only to public addresses.";
const UNSUPPORTED_RUNTIME_ERROR = "Canvas custom-domain requests are unavailable in this runtime; configure a secure egress proxy or use Netlify Functions.";

function json(statusCode, value) {
  return { statusCode, headers: CORS, body: JSON.stringify(value) };
}

function isPrivateAddress(address) {
  const net = require("net");
  const normalized = String(address).toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(normalized)) {
    const octets = normalized.split(".").map(Number);
    return octets[0] === 0 || octets[0] === 10 || octets[0] === 127 ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 0 && octets[2] === 0) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 198 && octets[1] >= 18 && octets[1] <= 19) ||
      (octets[0] === 198 && octets[1] === 51 && octets[2] === 100) ||
      (octets[0] === 203 && octets[1] === 0 && octets[2] === 113) ||
      octets[0] >= 224;
  }
  if (net.isIPv6(normalized)) {
    if (normalized.startsWith("::ffff:")) return true;
    return normalized === "::1" || normalized === "::" || normalized.startsWith("fc") ||
      normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
      normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("ff");
  }
  return false;
}

async function resolvePublicAddresses(hostname) {
  let records;
  try {
    records = await require("dns").promises.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error("Canvas domain could not be resolved.");
  }
  if (!records.length || records.some((record) => isPrivateAddress(record.address))) {
    throw new Error(PUBLIC_ADDRESS_ERROR);
  }
  return records;
}

async function normalizeCanvasDomain(value, resolve = true) {
  if (typeof value !== "string" || !value.trim() || value.length > 253) {
    throw new Error("Canvas domain must be a valid public HTTPS hostname.");
  }
  const input = value.trim();
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  let parsed;
  try { parsed = new URL(candidate); } catch { throw new Error("Canvas domain must be a valid public HTTPS hostname."); }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port ||
      parsed.pathname !== "/" || parsed.search || parsed.hash || !hostname ||
      hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") ||
      hostname.endsWith(".internal") || isPrivateAddress(hostname)) {
    throw new Error("Canvas domain must be a valid public HTTPS hostname.");
  }
  if (resolve) await resolvePublicAddresses(hostname);
  return hostname;
}

function nodeHttpsAvailable() {
  if (typeof process !== "undefined" && process.env?.AXISAI_RUNTIME === "cloudflare") return false;
  if (typeof WebSocketPair !== "undefined") return false;
  return typeof process !== "undefined" && process.versions?.node && typeof require === "function";
}

// The DNS result is captured before opening the socket, then supplied as a
// constant lookup result to https.request. TLS still uses the original
// hostname for SNI and certificate verification; Host is pinned as well.
async function requestCanvas(hostname, path, options = {}) {
  if (!nodeHttpsAvailable()) throw new Error(UNSUPPORTED_RUNTIME_ERROR);
  const records = await resolvePublicAddresses(hostname);
  const selected = records[0];
  const https = require("https");
  const headers = { ...(options.headers || {}), Host: hostname };
  return new Promise((resolve, reject) => {
    const request = https.request({
      protocol: "https:", hostname: selected.address, port: 443, path,
      method: options.method || "GET", headers, servername: hostname,
      rejectUnauthorized: true,
      lookup: (_host, _opts, callback) => callback(null, selected.address, selected.family)
    }, (response) => {
      const chunks = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({ status: response.statusCode || 0, ok: (response.statusCode || 0) >= 200 && (response.statusCode || 0) < 300, headers: response.headers, text: async () => body, json: async () => JSON.parse(body) });
      });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

function isAuthFailure(error) {
  return /not logged in|invalid or expired session/i.test(error?.message || "");
}

exports.handler = async (event) => {
  let user;
  try {
    const result = await getServiceToken(event.headers?.authorization, "canvas");
    user = result.user;
    const { access_token, extra } = result.token || {};
    if (typeof access_token !== "string" || !access_token || typeof extra?.canvas_domain !== "string") {
      return json(400, { error: "Canvas isn't set up yet — add your domain and token in Integrations." });
    }
    const resource = event.queryStringParameters?.resource || "users/self";
    if (typeof resource !== "string" || !ALLOWED_RESOURCES.has(resource)) return json(400, { error: "Unsupported Canvas resource." });
    const canvasDomain = await normalizeCanvasDomain(extra.canvas_domain);
    let res;
    try {
      res = await requestCanvas(canvasDomain, `/api/v1/${resource}`, { headers: { Authorization: `Bearer ${access_token}`, Accept: "application/json" } });
    } catch {
      await logSync(user.id, "canvas", "error", "Unable to reach Canvas server.");
      return json(502, { error: "Unable to reach Canvas server." });
    }
    if (res.status >= 300 && res.status < 400) {
      await logSync(user.id, "canvas", "error", "Canvas returned a redirect; credentials were not forwarded.");
      return json(502, { error: "Canvas returned a redirect. Check the Canvas domain in Integrations." });
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch {
      await logSync(user.id, "canvas", "error", `Canvas returned a non-JSON response (HTTP ${res.status}).`);
      return json(502, { error: `Canvas returned a non-JSON response (HTTP ${res.status}).` });
    }
    const message = res.status === 401 ? "Canvas credentials were rejected." : (res.ok ? null : (data?.errors?.[0]?.message || `Canvas returned HTTP ${res.status}.`));
    await logSync(user.id, "canvas", res.ok ? "success" : "error", message);
    return { statusCode: res.status, headers: CORS, body: JSON.stringify(res.status === 401 ? { error: message } : data) };
  } catch (e) {
    if (user) await logSync(user.id, "canvas", "error", e.message);
    return json(isAuthFailure(e) ? 401 : (user ? 502 : 503), { error: isAuthFailure(e) ? e.message : (user ? e.message : "Canvas service is temporarily unavailable.") });
  }
};

exports.normalizeCanvasDomain = normalizeCanvasDomain;
exports.requestCanvas = requestCanvas;
exports.UNSUPPORTED_RUNTIME_ERROR = UNSUPPORTED_RUNTIME_ERROR;
