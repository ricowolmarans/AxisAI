// POST /api/chat  { messages: [{role, content, imageIds?}, ...], model, fileContext }
// Header required: Authorization: Bearer <supabase access token>
// Env var required: GROQ_API_KEY
//
// Context is opt-in per message: a source only gets fetched if the latest
// user message mentions a keyword for it (e.g. "canvas", "outlook"). This
// used to fetch every configured integration on every single message
// regardless of relevance — slow, and it meant the model's context window
// was full of Canvas/Slack/Gmail noise even for "what's 2+2".
const { supabaseAdmin, verifyUser } = require("./lib/supabaseAdmin");
const { getGoogleAccessToken } = require("./lib/google");
const { getMicrosoftAccessToken } = require("./lib/microsoft");
const { GROQ_IMAGE_MODEL } = require("./lib/vision");

const RESPONSE_FORMAT_GUIDANCE = `Response behavior:
- For code, use fenced Markdown code blocks with a language identifier when known; never use raw HTML.
- Understand quiz, questionnaire, and interview requests from the user's natural language and conversation. Never depend on canned prompts, hardcoded subjects, or a fixed question list.
- When the user asks to be quizzed/tested or asks for a quiz they can take, use the topic and preferences they specify, along with relevant conversation or attachment context. If the topic is omitted but clear from context, use it; if not, ask one concise clarifying question in plain text before creating the quiz. For an interactive multiple-choice quiz, return exactly one fenced Markdown block labeled \`axis-quiz\` containing valid JSON: {title:string, instructions?:string, questions:[{question:string, choices:string[], answerIndex:integer zero-based, explanation?:string}]}. Choose sensible question count and difficulty when unspecified, within 2–10 questions and 2–6 choices each. Do not reveal answers in prose outside the block.
- When the user asks you to ask them questions, interview them, or coach them, ask one relevant question at a time in plain text, based on their stated purpose and context; wait for their answer and adapt the next question. Do not return a preset list, quiz card, or form unless they ask for one. If the subject or purpose is missing, ask what they want to explore.
- When the user explicitly asks for a questionnaire, form, or survey, tailor it to their stated purpose, audience, and constraints; never use a generic preset. If the purpose is unclear, ask one concise clarifying question first. Otherwise return exactly one fenced Markdown block labeled \`axis-questionnaire\` containing valid JSON: {title:string, description?:string, fields:[{name:string, label:string, type:'text'|'textarea'|'email'|'date'|'select'|'radio'|'checkbox'|'multiselect', required?:boolean, options?:string[]}]}. Include only relevant fields; use options for select, radio, and multiselect fields. If they ask to be interviewed one question at a time, use plain text instead of a form.
- Do not force quiz, questionnaire, or interview formats for unrelated requests; keep ordinary requests as plain chat.
- Keep all JSON valid and follow the requested output format exactly.`;

// Keyword -> source mapping. First match wins per source; add synonyms here
// rather than in the fetch functions themselves.
const SOURCE_KEYWORDS = {
  canvas: ["canvas"],
  slack: ["slack"],
  gmail: ["gmail", "email", "e-mail", "inbox"],
  outlook: ["outlook"],
  teams: ["teams", "microsoft teams", "ms teams"],
  github: ["github", "git hub"],
  notion: ["notion"]
};

function detectRequestedSources(messages) {
  const lastUserMsg = [...messages].reverse().find(m => m.role === "user");
  const text = (lastUserMsg?.content || "").toLowerCase();
  const requested = new Set();
  for (const [source, keywords] of Object.entries(SOURCE_KEYWORDS)) {
    if (keywords.some(kw => text.includes(kw))) requested.add(source);
  }
  return requested;
}

async function getCanvasContext(tokens) {
  const t = tokens.canvas;
  if (!t?.access_token || !t?.extra?.canvas_domain) return null;
  try {
    const res = await fetch(`https://${t.extra.canvas_domain}/api/v1/users/self/todo`, {
      headers: { Authorization: `Bearer ${t.access_token}` }
    });
    if (!res.ok) return `Canvas: couldn't fetch to-do items (status ${res.status}).`;
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return "Canvas: no pending to-do items.";
    const items = data.slice(0, 8).map(i => `- ${i.assignment?.name || i.title || "Untitled"}${i.assignment?.due_at ? ` (due ${i.assignment.due_at})` : ""}`).join("\n");
    return `Canvas to-do items:\n${items}`;
  } catch (e) {
    return `Canvas: error fetching data (${e.message}).`;
  }
}

async function getSlackContext(tokens) {
  const t = tokens.slack;
  if (!t?.access_token) return null;
  try {
    const res = await fetch("https://slack.com/api/conversations.list?types=im", {
      headers: { Authorization: `Bearer ${t.access_token}` }
    });
    const data = await res.json();
    if (!data.ok) return `Slack: ${data.error}`;
    return `Slack: you have ${data.channels?.length || 0} open DM conversations.`;
  } catch (e) {
    return `Slack: error fetching data (${e.message}).`;
  }
}

async function getGmailContext(tokens) {
  const t = tokens.gmail;
  if (!t?.refresh_token) return null;
  try {
    const accessToken = await getGoogleAccessToken(t.refresh_token);
    const listRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const listData = await listRes.json();
    if (!listRes.ok) return `Gmail: ${listData.error?.message || "error fetching data"}`;

    const subjects = await Promise.all((listData.messages || []).map(async (m) => {
      const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`, {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const msgData = await msgRes.json();
      const headers = msgData.payload?.headers || [];
      return `- ${headers.find(h => h.name === "Subject")?.value || "(no subject)"} (from ${headers.find(h => h.name === "From")?.value || ""})`;
    }));
    return subjects.length ? `Recent Gmail subjects:\n${subjects.join("\n")}` : "Gmail: inbox is empty.";
  } catch (e) {
    return `Gmail: error fetching data (${e.message}).`;
  }
}

async function getGithubContext(tokens) {
  const t = tokens.github;
  if (!t?.access_token) return null;
  try {
    const res = await fetch("https://api.github.com/notifications?per_page=5", {
      headers: { Authorization: `Bearer ${t.access_token}`, Accept: "application/vnd.github+json" }
    });
    const data = await res.json();
    if (!res.ok) return `GitHub: ${data.message || "error fetching data"}`;
    if (!Array.isArray(data) || data.length === 0) return "GitHub: no unread notifications.";
    const items = data.map(n => `- [${n.repository?.full_name}] ${n.subject?.title} (${n.reason})`).join("\n");
    return `GitHub notifications:\n${items}`;
  } catch (e) {
    return `GitHub: error fetching data (${e.message}).`;
  }
}

async function getNotionContext(tokens) {
  const t = tokens.notion;
  if (!t?.access_token) return null;
  try {
    const res = await fetch("https://api.notion.com/v1/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${t.access_token}`, "Content-Type": "application/json", "Notion-Version": "2022-06-28" },
      body: JSON.stringify({ page_size: 5, sort: { direction: "descending", timestamp: "last_edited_time" } })
    });
    const data = await res.json();
    if (!res.ok) return `Notion: ${data.message || "error fetching data"}`;
    const items = (data.results || []).map(p => {
      const title = p.properties?.title?.title?.[0]?.plain_text || p.properties?.Name?.title?.[0]?.plain_text || "Untitled";
      return `- ${title}`;
    });
    return items.length ? `Recently edited Notion pages:\n${items.join("\n")}` : "Notion: no recent pages found.";
  } catch (e) {
    return `Notion: error fetching data (${e.message}).`;
  }
}

async function getTeamsContext(tokens) {
  const t = tokens.microsoft;
  if (!t?.refresh_token) return null;
  try {
    const accessToken = await getMicrosoftAccessToken(t.refresh_token);
    const res = await fetch("https://graph.microsoft.com/v1.0/me/chats?$top=5&$orderby=lastUpdatedDateTime desc", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await res.json();
    if (!res.ok) return `Teams: ${data.error?.message || "error fetching data"}${data.error?.code === "Authorization_RequestDenied" ? " (try reconnecting Microsoft — this needs a newer permission grant)" : ""}`;
    const chats = (data.value || []).map(c => `- ${c.topic || c.chatType} (updated ${c.lastUpdatedDateTime})`);
    return chats.length ? `Recent Teams chats:\n${chats.join("\n")}` : "Teams: no recent chats.";
  } catch (e) {
    return `Teams: error fetching data (${e.message}).`;
  }
}

async function getOutlookContext(tokens) {
  const t = tokens.microsoft;
  if (!t?.refresh_token) return null;
  try {
    const accessToken = await getMicrosoftAccessToken(t.refresh_token);
    const res = await fetch("https://graph.microsoft.com/v1.0/me/messages?$top=5&$select=subject,from", {
      headers: { Authorization: `Bearer ${accessToken}` }
    });
    const data = await res.json();
    if (!res.ok) return `Outlook: ${data.error?.message || "error fetching data"}`;
    const subjects = (data.value || []).map(m => `- ${m.subject || "(no subject)"} (from ${m.from?.emailAddress?.address || ""})`);
    return subjects.length ? `Recent Outlook subjects:\n${subjects.join("\n")}` : "Outlook: inbox is empty.";
  } catch (e) {
    return `Outlook: error fetching data (${e.message}).`;
  }
}

const MAX_IMAGES_PER_REQUEST = 3;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseMessageImageIds(messages) {
  return messages.map((message) => {
    if (message.role !== "user" || message.imageIds === undefined) return [];
    if (!Array.isArray(message.imageIds)) throw new Error("Image references must be a list of uploaded file IDs.");
    const ids = [...new Set(message.imageIds)];
    if (ids.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))) {
      throw new Error("An image reference is invalid. Please reattach the image.");
    }
    if (ids.length > MAX_IMAGES_PER_REQUEST) {
      throw new Error(`Attach no more than ${MAX_IMAGES_PER_REQUEST} images to one message.`);
    }
    return ids;
  });
}

function selectImageIdsForRequest(messages, idsByMessage) {
  let lastUserIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") { lastUserIndex = index; break; }
  }
  const selected = new Set(idsByMessage[lastUserIndex] || []);
  for (let index = lastUserIndex - 1; index >= 0 && selected.size < MAX_IMAGES_PER_REQUEST; index -= 1) {
    const ids = idsByMessage[index] || [];
    for (let offset = ids.length - 1; offset >= 0 && selected.size < MAX_IMAGES_PER_REQUEST; offset -= 1) {
      selected.add(ids[offset]);
    }
  }
  return selected;
}

function contentWithImages(text, ids, signedUrls) {
  if (!ids.length) return text;
  const parts = [];
  if (text) parts.push({ type: "text", text });
  for (const id of ids) {
    const url = signedUrls.get(id);
    if (url) parts.push({ type: "image_url", image_url: { url } });
  }
  return parts.length ? parts : text;
}

function extractReplyText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => typeof part?.text === "string" ? part.text : "").filter(Boolean).join("\n");
  }
  return "";
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return { statusCode: 405, body: "Method not allowed" };

  let body;
  try { body = JSON.parse(event.body); } catch { return { statusCode: 400, body: "Invalid JSON" }; }
  const { messages, model, fileContext } = body;
  if (!Array.isArray(messages) || messages.length === 0 || messages.some((message) => !message || typeof message.role !== "string" || typeof message.content !== "string")) {
    return { statusCode: 400, body: JSON.stringify({ error: "messages (array of role/content messages) are required." }) };
  }

  let idsByMessage;
  try {
    idsByMessage = parseMessageImageIds(messages);
  } catch (error) {
    return { statusCode: 400, body: JSON.stringify({ error: error.message }) };
  }
  const selectedImageIds = selectImageIdsForRequest(messages, idsByMessage);
  const hasImages = selectedImageIds.size > 0;
  if (!hasImages && (typeof model !== "string" || !model.trim())) {
    return { statusCode: 400, body: JSON.stringify({ error: "A Groq model ID is required for text-only messages." }) };
  }
  const modelId = hasImages ? GROQ_IMAGE_MODEL : model.trim();

  const requestedSources = detectRequestedSources(messages);

  let user, tokens = {};
  try {
    user = await verifyUser(event.headers.authorization);
    if (requestedSources.size > 0) {
      const { data, error } = await supabaseAdmin.from("integration_tokens").select("*").eq("user_id", user.id);
      if (error) throw new Error(error.message);
      (data || []).forEach(row => { tokens[row.service] = row; });
    }
  } catch (e) {
    return { statusCode: 401, body: JSON.stringify({ error: e.message }) };
  }

  const sourceFetchers = {
    canvas: () => getCanvasContext(tokens),
    slack: () => getSlackContext(tokens),
    gmail: () => getGmailContext(tokens),
    outlook: () => getOutlookContext(tokens),
    teams: () => getTeamsContext(tokens),
    github: () => getGithubContext(tokens),
    notion: () => getNotionContext(tokens)
  };

  const contextPieces = (await Promise.all(
    [...requestedSources].map(source => sourceFetchers[source]())
  )).filter(Boolean);

  const signedUrls = new Map();
  if (hasImages) {
    const imageIds = [...selectedImageIds];
    const { data: files, error: filesError } = await supabaseAdmin
      .from("uploaded_files")
      .select("id, user_id, storage_path, filename, mime_type, size_bytes, kind")
      .in("id", imageIds)
      .eq("user_id", user.id);
    if (filesError) return { statusCode: 500, body: JSON.stringify({ error: "Could not load the attached images." }) };
    const filesById = new Map((files || []).map((file) => [file.id, file]));
    if (filesById.size !== imageIds.length) {
      return { statusCode: 400, body: JSON.stringify({ error: "One or more attached images are unavailable. Please reattach them." }) };
    }

    let totalImageBytes = 0;
    for (const id of imageIds) {
      const file = filesById.get(id);
      const mimeType = String(file.mime_type || "").toLowerCase();
      const sizeBytes = Number(file.size_bytes || 0);
      if (file.kind !== "image" || !IMAGE_MIME_TYPES.has(mimeType) || !file.storage_path.startsWith(`${user.id}/`)) {
        return { statusCode: 400, body: JSON.stringify({ error: "An attachment is not a supported image. Use PNG, JPEG, WebP, or GIF." }) };
      }
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
        return { statusCode: 400, body: JSON.stringify({ error: "Could not verify image size. Reattach the image and try again." }) };
      }
      totalImageBytes += sizeBytes;
      if (totalImageBytes > MAX_IMAGE_BYTES) {
        return { statusCode: 413, body: JSON.stringify({ error: "The combined image size must be 20 MB or smaller for Groq vision." }) };
      }
      const { data: signedData, error: signError } = await supabaseAdmin.storage
        .from("uploads")
        .createSignedUrl(file.storage_path, 300);
      if (signError || !signedData?.signedUrl) {
        return { statusCode: 500, body: JSON.stringify({ error: "Could not create a temporary link for an attached image." }) };
      }
      signedUrls.set(id, signedData.signedUrl);
    }
  }

  // fileContext is a plain string the frontend builds from any files
  // attached to this message (zip listings, text previews, image
  // descriptions) — kept separate from the integrations pieces above since
  // it's per-message rather than per-conversation.
  if (typeof fileContext === "string" && fileContext.trim()) contextPieces.push(`Attached file(s):\n${fileContext}`);

  const contextBlock = contextPieces.length
    ? `Context from the user's connected sources (read-only — never suggest sending/replying anywhere):\n\n${contextPieces.join("\n\n")}`
    : "";

  const userMessages = messages.map((message, index) => ({
    role: message.role,
    content: contentWithImages(
      message.content,
      (idsByMessage[index] || []).filter((id) => selectedImageIds.has(id)),
      signedUrls
    )
  }));
  const systemContent = contextBlock ? `${RESPONSE_FORMAT_GUIDANCE}\n\n${contextBlock}` : RESPONSE_FORMAT_GUIDANCE;
  const outboundMessages = [{ role: "system", content: systemContent }, ...userMessages];

  const endpoint = "https://api.groq.com/openai/v1/chat/completions";
  const key = process.env.GROQ_API_KEY;
  if (!key) return { statusCode: 500, body: JSON.stringify({ error: "Missing GROQ_API_KEY env var." }) };

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId, messages: outboundMessages })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = data.error?.message || `Groq returned HTTP ${res.status}.`;
      const imageError = hasImages && /image|vision|multimodal|content|modality/i.test(detail);
      return {
        statusCode: res.status,
        body: JSON.stringify({ error: imageError ? `Groq could not process this image request with ${GROQ_IMAGE_MODEL}. ${detail}` : detail })
      };
    }

    return {
      statusCode: res.status,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: JSON.stringify({
        reply: extractReplyText(data.choices?.[0]?.message?.content) || "No content returned.",
        usedContext: contextPieces.length > 0,
        model: modelId
      })
    };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
  }
};
