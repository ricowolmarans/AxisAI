
// Shared build step for Netlify and Cloudflare. Public browser configuration
// is injected into the static page; server-only secrets never enter it.
const fs = require("node:fs");
const path = require("node:path");

function loadEnvFile(filename) {
  const file = path.join(__dirname, filename);
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    process.env[match[1]] = value;
  }
}

// Shell/CI values have priority; local Netlify and Wrangler files are fallbacks.
loadEnvFile(".env");
loadEnvFile(".dev.vars");

const templatePath = path.join(__dirname, "index.template.html");
const outDir = path.join(__dirname, "public");
const outPath = path.join(outDir, "index.html");
const template = fs.readFileSync(templatePath, "utf8");

const values = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
  // These client IDs are public; deployment-specific values can override the
  // existing public defaults without editing the HTML template.
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "683309443003-kjejjg0k1hunj6cq75qek93hrh8fequl.apps.googleusercontent.com",
  MS_CLIENT_ID: process.env.MS_CLIENT_ID || "11f77f8c-df04-42ef-8557-3a67d8bb58a5",
  GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID || "Ov23ctz1hWhp2uyEKZ6s",
  NOTION_CLIENT_ID: process.env.NOTION_CLIENT_ID || "",
  CANVA_CLIENT_ID: process.env.CANVA_CLIENT_ID || ""
};

const missing = ["SUPABASE_URL", "SUPABASE_ANON_KEY"].filter((key) => !values[key]);
if (missing.length) {
  const message = `Missing build variable(s): ${missing.join(", ")}. Set them in the deployment environment or a local .env/.dev.vars file.`;
  if (process.env.REQUIRE_SUPABASE_CONFIG === "1") throw new Error(message);
  console.warn(`Warning: ${message} The app will show its configuration banner until these values are set and rebuilt.`);
}

function asJavaScriptString(value, placeholder) {
  if (value === undefined || value === null || value === "") return JSON.stringify(placeholder);
  return JSON.stringify(String(value))
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

let html = template;
for (const key of Object.keys(values)) {
  const placeholder = `__${key}__`;
  html = html.replaceAll(`"${placeholder}"`, asJavaScriptString(values[key], placeholder));
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outPath, html);
console.log(`Built ${path.relative(__dirname, outPath)} for Netlify/Cloudflare.`);
