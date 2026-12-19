-- Add Gemini and Tavily as supported per-user services. Existing rows and tables stay intact.
alter table public.connected_accounts
  drop constraint if exists connected_accounts_service_check;
alter table public.connected_accounts
  add constraint connected_accounts_service_check
  check (service in ('canvas','gmail','microsoft','slack','github','notion','canva','gemini','tavily'));

alter table public.integration_tokens
  drop constraint if exists integration_tokens_service_check;
alter table public.integration_tokens
  add constraint integration_tokens_service_check
  check (service in ('canvas','gmail','microsoft','slack','github','notion','canva','gemini','tavily'));
