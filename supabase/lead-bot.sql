-- Lead bot (Phase 1): conversations with leads by text, missed calls and lead photos.
-- Run once in Supabase → SQL Editor, after schema.sql. Running it again is safe.
--
-- The bot's own Supabase function (lead-bot) writes these tables with the service key.
-- The app reads them as you, and can only see and change your own rows.

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  phone text not null,                         -- +447… format
  customer_id text,                            -- the customer's id in records
  name text not null default '',
  source text not null default '',
  mode text not null default 'bot' check (mode in ('bot', 'callum')),  -- who replies
  needs_callum boolean not null default false, -- handed over and waiting for you
  handover_reason text not null default '',
  summary text not null default '',
  details jsonb not null default '{}'::jsonb,  -- what the bot has found out so far
  photo_token text not null default replace(gen_random_uuid()::text, '-', ''),
  opted_out boolean not null default false,    -- texted STOP
  unread int not null default 0,
  last_message text not null default '',
  last_message_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (user_id, phone)
);
create unique index if not exists conversations_photo_token on public.conversations (photo_token);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  direction text not null check (direction in ('in', 'out')),
  sender text not null check (sender in ('customer', 'bot', 'callum', 'system')),
  body text not null default '',
  media jsonb not null default '[]'::jsonb,    -- storage paths of photos
  twilio_sid text,
  status text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists messages_conv on public.messages (conversation_id, created_at);

-- Calls to the business number, used to spot missed calls and stop call-divert loops.
create table if not exists public.calls (
  call_sid text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  from_number text not null default '',
  status text not null default 'ringing',
  created_at timestamptz not null default now()
);

alter table public.conversations enable row level security;
alter table public.messages enable row level security;
alter table public.calls enable row level security;

drop policy if exists "Own conversations" on public.conversations;
create policy "Own conversations" on public.conversations
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "Own messages (read)" on public.messages;
create policy "Own messages (read)" on public.messages
  for select using (auth.uid() = user_id);

drop policy if exists "Own calls (read)" on public.calls;
create policy "Own calls (read)" on public.calls
  for select using (auth.uid() = user_id);

-- Live updates in the app
alter table public.conversations replica identity full;
alter table public.messages replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.conversations;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.messages;
exception when duplicate_object then null; end $$;

-- Photos customers send through their upload link. Private: only you can view them.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('lead-photos', 'lead-photos', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do nothing;

drop policy if exists "Owner reads lead photos" on storage.objects;
create policy "Owner reads lead photos" on storage.objects
  for select using (bucket_id = 'lead-photos' and (storage.foldername(name))[1] = auth.uid()::text);
