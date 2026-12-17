-- Add image attachment references to saved messages for visual follow-up turns.
-- This stores only uploaded_files IDs; private signed URLs are created per request.
alter table public.messages
  add column if not exists attachments jsonb not null default '[]'::jsonb;
