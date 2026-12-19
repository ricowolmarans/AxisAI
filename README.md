# AxisAI — Netlify and Cloudflare deployment options

AxisAI is a single-page AI workspace for chat, conversation history, file attachments, and connected services. It keeps the existing dark/teal visual design and Supabase setup, supports Groq and Google Gemini chat, adds Tavily web search, and retains separate Cloudflare Workers and Netlify deployment options.

Both hosts use the same Supabase project and the same API handler source. Deploying one does not deploy the other; each has its own configuration and environment variables.

## What is included

- Sign-in, saved chats, Groq/Gemini AI chat, a deployment-key status/test card for Gemini, and a per-user Tavily integration alongside Canvas, Gmail, Microsoft/Outlook and Teams, Slack, GitHub, Notion, and Canva.
- Private file uploads directly to the Supabase `uploads` Storage bucket using a signed upload URL, followed by server-side metadata processing. Image-bearing messages can use Gemini vision or Groq's vision model; text and ZIP summaries continue to feed chat context.
- Separate account-level default-provider and default-model controls in Settings. A default model is remembered for each provider; new chats start with the selected provider's model. The Home model ID field remains editable for the current chat.
- Search-oriented requests use Tavily for a bounded set of web results; the assistant is instructed to cite the returned source URLs.
- Netlify Functions using `netlify.toml` and `/api/*` redirects.
- Cloudflare Workers with Static Assets using `wrangler.jsonc`; the Worker routes `/api/*` to the same handler modules while static files are served from `public/`.
- A shared build step that injects public Supabase configuration and OAuth client IDs into the generated `public/index.html`. Service-role keys, provider secrets, and user integration tokens are not injected into the page.

## Supabase setup

1. Create or select the Supabase project you want both deployments to use.
2. Run `supabase/schema.sql` in the Supabase SQL editor. This creates the app tables and RLS policies, including `uploaded_files`, message attachment metadata, and account AI defaults.
3. Create a **private** Storage bucket named `uploads`. The upload endpoints depend on this bucket.
4. Restrict the bucket to the caller's own folder. The intended object path is `<user_id>/<timestamp>-<filename>`. If equivalent policies are not already present, run:

   ```sql
   create policy "Users manage their own upload files"
     on storage.objects for all
     using (bucket_id = 'uploads' and (storage.foldername(name))[1] = auth.uid()::text)
     with check (bucket_id = 'uploads' and (storage.foldername(name))[1] = auth.uid()::text);
   ```

5. Copy the Supabase project URL, public anon key, and service-role key. Use the anon key only as a public build value; keep the service-role key server-side.

The uploaded-file flow is: `/api/upload-file-init` creates a short-lived signed URL, the browser sends the raw file bytes directly to Supabase Storage, and `/api/upload-file-finalize` classifies the file and saves its metadata. This avoids sending base64 file bodies through a serverless function.

For an existing Supabase database, apply the additive migrations in `supabase/migrations/`: `20261217_add_message_attachments.sql` enables saved image references; `20261219_add_gemini_tavily_services.sql` historically extended the service allowlists; and `20261219_add_account_ai_defaults.sql` adds the separate provider and per-provider model preferences. Gemini keys from the earlier per-user design are no longer read or accepted; chat uses `GEMINI_API_KEY` from the deployment environment. Tavily remains per-user. These migrations preserve existing tables and data.

The Home model ID field can be edited for the current chat. Settings separately remember the account's default provider and a default model for Groq and for Gemini; starting a new chat loads the selected provider's saved model. Groq image-bearing conversations use the canonical vision model ID `qwen/qwen3.8-27b`; Gemini can receive supported images inline. The server verifies ownership of each uploaded file and creates a short-lived Supabase signed URL; signed URLs are never saved in chat history. Groq image requests are limited to three images and 20 MB combined; Gemini requests are limited to three images and 12 MB combined. Groq and Gemini use deployment-side server environment variables (`GROQ_API_KEY` and `GEMINI_API_KEY`); Gemini keys are not stored per account.

Gemini is called through its `generateContent` API. Set `GEMINI_API_KEY` in the deployment's server environment; for Netlify, add it under the site's environment variables and redeploy. The Integrations screen can test the deployment key but never accepts or stores a per-user Gemini key. Tavily is called only for explicit search/research/web-oriented prompts (or when the user names Tavily), using basic search depth and at most five bounded excerpts. Each user's Tavily API key remains in **Integrations** and can be live-tested. The chat uses Gemini only when that provider is selected in Settings.

## Environment variables

The same names are used by both deployment options. Keep local `.env` and `.dev.vars` files out of version control; `.gitignore` already excludes them.

| Variable | Frontend build | Server runtime | Purpose |
|---|:---:|:---:|---|
| `SUPABASE_URL` | Yes | Yes | Shared Supabase project URL |
| `SUPABASE_ANON_KEY` | Yes | No | Public browser key |
| `SUPABASE_SERVICE_ROLE_KEY` | No | Yes | Server-only Supabase access |
| `GROQ_API_KEY` | No | Yes | Groq chat and image analysis |
| `GEMINI_API_KEY` | No | Yes | Shared deployment-side Gemini chat, vision, and connection test |
| Tavily API key | No | No | Entered per user in Integrations; stored server-side in Supabase `integration_tokens` |
| `GOOGLE_CLIENT_ID` | Yes | Yes | Gmail OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | No | Yes | Gmail OAuth secret |
| `GOOGLE_ALLOWED_ORIGINS` | No | Optional | Comma-separated exact origins for additional Gmail popup deployments; `https://axisai-rico.netlify.app` and local development origins are built in |
| `MS_CLIENT_ID`, `MS_CLIENT_SECRET`, `MS_REDIRECT_URI` | ID | Yes | Microsoft OAuth settings |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_REDIRECT_URI` | ID | Yes | GitHub OAuth settings |
| `NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`, `NOTION_REDIRECT_URI` | ID | Yes | Notion OAuth settings |
| `CANVA_CLIENT_ID`, `CANVA_CLIENT_SECRET`, `CANVA_REDIRECT_URI` | ID | Yes | Canva OAuth settings |

“ID” means the client ID is injected into the browser build and is public by design; its secret must remain server-side. Existing Google, Microsoft, and GitHub public client IDs are retained as build defaults, and deployment variables can override them. Add Notion and Canva client IDs if you use those integrations.

The front end reads the Supabase URL and anon key at build time. `build-inject.js` reads shell/CI values first, then `.env` and `.dev.vars`; it never loads `*_CLIENT_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, or provider API keys into the HTML.

## Netlify option

Netlify continues to use `netlify.toml`, `netlify/functions/`, and the existing `/api/*` redirect. Set `GEMINI_API_KEY` and other server-only variables in the Netlify site's environment settings, not in source files or `netlify.toml`. After adding or changing a variable, redeploy the site for Functions to use it. `SUPABASE_URL` and `SUPABASE_ANON_KEY` are required for a configured build.

For local development:

```bash
npm ci
cp .env.example .env
# Fill in the values in .env
npm run dev:netlify
```

Connect the repository to Netlify for its normal build-and-deploy flow, or run `npm run deploy:netlify` from a linked Netlify project when you choose to deploy.

## Cloudflare option

Cloudflare uses a separate Worker entry point (`cloudflare/worker.js`) and `wrangler.jsonc`. It is configured as a Worker with Static Assets, with Worker-first routing only for `/api/*`. The adapter translates requests into the existing handler event format, so the integration and chat logic is not duplicated.

For local development:

```bash
npm ci
cp .dev.vars.example .dev.vars
# Fill in the values in .dev.vars
npm run dev:cloudflare
```

For a production Cloudflare deployment:

1. Add server runtime values in Cloudflare Worker **Settings → Variables and Secrets** (or with `npx wrangler secret put VARIABLE_NAME`). Include the Supabase service-role key, `GROQ_API_KEY`, `GEMINI_API_KEY`, OAuth client IDs/secrets, and each OAuth redirect URI. Keep secrets in Cloudflare, not in `wrangler.jsonc`.
2. Supply `SUPABASE_URL` and `SUPABASE_ANON_KEY` to the build environment, along with any OAuth client IDs you want injected. A local `.env` file is supported for CLI builds; in CI, set them as build variables.
3. Run `npm run deploy:cloudflare` from the project root. The script builds `public/index.html` and then invokes Wrangler.

`wrangler.jsonc` enables Node compatibility because the Cloudflare adapter reuses the repository's existing CommonJS function modules. No Cloudflare deployment has been run as part of these source changes.

## OAuth callback URLs

Each deployment has its own public origin. Set each runtime `*_REDIRECT_URI` to that deployment's exact callback URL:

- Microsoft: `https://<site-host>/ms-callback.html`
- GitHub: `https://<site-host>/github-callback.html`
- Notion: `https://<site-host>/notion-callback.html`
- Canva: `https://<site-host>/canva-callback.html`

Register the corresponding origins and callback URLs with each provider. Google uses a popup flow, so its OAuth client needs the origin for each host. The current production Netlify origin (`https://axisai-rico.netlify.app`) and local development origins are accepted by the server; add any other deployment origin to `GOOGLE_ALLOWED_ORIGINS` as an exact comma-separated origin, without a path or trailing slash. The Cloudflare Worker adapter passes this setting through from Worker variables. If a provider's OAuth client permits only one callback URL, use separate provider clients for the Netlify and Cloudflare sites, and set each site's matching IDs, secrets, and redirect URI.

Canvas and Slack credentials remain per-user and are saved from the Integrations screen. They are not app-wide deployment variables. Canvas custom-domain requests use DNS pinning with TLS hostname verification in Netlify Functions; on Cloudflare Workers they fail closed because the Worker HTTPS client cannot pin DNS while preserving hostname verification. To use custom Canvas domains on Cloudflare, configure a secure egress proxy that provides pinned outbound TLS requests.

## Build and verification commands

```bash
npm ci
SUPABASE_URL=https://your-project.supabase.co SUPABASE_ANON_KEY=your-public-anon-key npm run build
```

The build writes `public/index.html`; it is generated and ignored by Git. For Netlify, the configured build command runs automatically. For Cloudflare, `npm run deploy:cloudflare` performs the build before deploying.

## Existing app scope

The assistant only fetches a source when the latest user message explicitly names it; generic email/inbox requests check Gmail and Outlook. Reads are bounded: Gmail and Outlook provide up to three recent inbox excerpts, Slack provides up to five messages in each of at most three DM conversations, Notion provides short excerpts from up to three recently edited pages, Canva provides design metadata only, and Teams provides recent chat metadata. GitHub context is unread notifications; Canvas context is to-do items. Chat uses these sources read-only and does not run background syncs; the separate existing Teams API also supports sending messages with the relevant granted permissions. Mention a source in chat to request its connected data; failures and disconnected accounts are surfaced rather than described as successful reads.

The Microsoft app client secret must be current in each deployment's provider configuration. If it expires, an administrator must replace `MS_CLIENT_SECRET` and users must reconnect Microsoft. The existing tables for `ai_memory` and `documents` remain in the schema, but their UI/workflows are unfinished. Periodic background sync is also not implemented.
