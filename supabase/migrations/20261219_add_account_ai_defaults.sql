-- Persist the selected default provider and each provider's default model on the account profile.
-- Existing accounts retain their current Groq default; the Settings controls can change it.
alter table public.profiles
  add column if not exists ai_provider text not null default 'groq';
alter table public.profiles
  drop constraint if exists profiles_ai_provider_check;
alter table public.profiles
  add constraint profiles_ai_provider_check check (ai_provider in ('groq','gemini'));
alter table public.profiles
  add column if not exists ai_models jsonb not null default '{"groq":"openai/gpt-oss-120b","gemini":"gemini-4-neon"}'::jsonb;
