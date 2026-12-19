import analyzeFile from "../netlify/functions/analyze-file.js";
import canvaOAuthExchange from "../netlify/functions/canva-oauth-exchange.js";
import canva from "../netlify/functions/canva.js";
import canvas from "../netlify/functions/canvas.js";
import chat from "../netlify/functions/chat.js";
import githubOAuthExchange from "../netlify/functions/github-oauth-exchange.js";
import github from "../netlify/functions/github.js";
import gemini from "../netlify/functions/gemini.js";
import gmail from "../netlify/functions/gmail.js";
import googleOAuthExchange from "../netlify/functions/google-oauth-exchange.js";
import msOAuthExchange from "../netlify/functions/ms-oauth-exchange.js";
import notionOAuthExchange from "../netlify/functions/notion-oauth-exchange.js";
import notion from "../netlify/functions/notion.js";
import outlook from "../netlify/functions/outlook.js";
import saveCredentials from "../netlify/functions/save-credentials.js";
import slack from "../netlify/functions/slack.js";
import tavily from "../netlify/functions/tavily.js";
import teams from "../netlify/functions/teams.js";
import uploadFileFinalize from "../netlify/functions/upload-file-finalize.js";
import uploadFileInit from "../netlify/functions/upload-file-init.js";

const handlers = {
  "analyze-file": analyzeFile.handler,
  "canva-oauth-exchange": canvaOAuthExchange.handler,
  canva: canva.handler,
  canvas: canvas.handler,
  chat: chat.handler,
  "github-oauth-exchange": githubOAuthExchange.handler,
  github: github.handler,
  gemini: gemini.handler,
  gmail: gmail.handler,
  "google-oauth-exchange": googleOAuthExchange.handler,
  "ms-oauth-exchange": msOAuthExchange.handler,
  "notion-oauth-exchange": notionOAuthExchange.handler,
  notion: notion.handler,
  outlook: outlook.handler,
  "save-credentials": saveCredentials.handler,
  slack: slack.handler,
  tavily: tavily.handler,
  teams: teams.handler,
  "upload-file-finalize": uploadFileFinalize.handler,
  "upload-file-init": uploadFileInit.handler
};

// Existing handlers use process.env. Populate only the known app bindings
// from this Worker environment before invoking a handler; this keeps the same
// source code usable on Netlify and avoids per-request configuration leakage.
const runtimeKeys = [
  "SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "GROQ_API_KEY", "GEMINI_API_KEY",
  "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_ALLOWED_ORIGINS", "MS_CLIENT_ID", "MS_CLIENT_SECRET", "MS_REDIRECT_URI",
  "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "GITHUB_REDIRECT_URI",
  "NOTION_CLIENT_ID", "NOTION_CLIENT_SECRET", "NOTION_REDIRECT_URI",
  "CANVA_CLIENT_ID", "CANVA_CLIENT_SECRET", "CANVA_REDIRECT_URI"
];

function hydrateRuntimeEnv(env) {
  for (const key of runtimeKeys) {
    const value = env[key];
    if (typeof value === "string" && value && !process.env[key]) {
      process.env[key] = value;
    }
  }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

function toResponse(result) {
  const headers = new Headers(result.headers || {});
  let body = result.body ?? null;
  if (result.isBase64Encoded && typeof body === "string") {
    body = Uint8Array.from(atob(body), (character) => character.charCodeAt(0));
  } else if (body !== null && typeof body !== "string" && !(body instanceof ArrayBuffer)) {
    body = JSON.stringify(body);
  }
  return new Response(body, { status: result.statusCode || 200, headers });
}

export default {
  async fetch(request, env) {
    // Node's https.request options cannot atomically pin DNS while preserving
    // hostname TLS verification in the Worker fetch-backed implementation.
    // Canvas custom-domain requests therefore fail closed on this platform.
    process.env.AXISAI_RUNTIME = "cloudflare";
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const name = url.pathname.slice("/api/".length).replace(/\/+$/, "");
    const handler = handlers[name];
    if (!handler) return jsonResponse({ error: "API route not found." }, 404);

    hydrateRuntimeEnv(env);
    const method = request.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? null : await request.text();
    const event = {
      httpMethod: method,
      headers: Object.fromEntries(request.headers.entries()),
      body,
      queryStringParameters: Object.fromEntries(url.searchParams.entries()),
      path: url.pathname,
      rawUrl: request.url,
      isBase64Encoded: false
    };

    try {
      const result = await handler(event);
      return toResponse(result || { statusCode: 204, body: null });
    } catch (error) {
      console.error(`API handler ${name} failed`, error);
      return jsonResponse({ error: "Internal server error." }, 500);
    }
  }
};
