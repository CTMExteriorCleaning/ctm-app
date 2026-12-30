-- Online quotes: lets a customer open their own quote from a private link, and accept it,
-- decline it or ask a question. Run once in Supabase → SQL Editor. Running it again is safe.
--
-- Each quote gets a long random link code (shareToken) when the app saves it. These two
-- functions only ever look up the one quote with that exact code, and only show what's
-- on the quote (the "pub" copy the app keeps up to date), plus your business details.
-- Nobody with a link can see anything else in the app, or change anything but that
-- quote's answer.

create index if not exists records_quote_share_token
  on public.records ((data->>'shareToken')) where col = 'quotes';

-- Today's date in the UK, as YYYY-MM-DD.
create or replace function public.uk_today()
returns text language sql stable
as $$ select to_char(now() at time zone 'Europe/London', 'YYYY-MM-DD') $$;

-- What the customer's page shows. Counts the open unless track is false (your own preview).
create or replace function public.quote_public(qt text, track boolean default true)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r public.records;
  b jsonb;
begin
  if length(coalesce(qt, '')) < 24 then return null; end if;
  select * into r from public.records where col = 'quotes' and data->>'shareToken' = qt limit 1;
  if not found or r.data->'pub' is null then return null; end if;

  if track then
    update public.records
       set data = data || jsonb_build_object(
             'opens', coalesce((data->>'opens')::int, 0) + 1,
             'openedAt', coalesce(nullif(data->'openedAt', 'null'::jsonb), to_jsonb(now())),
             'lastOpenedAt', now()),
           updated_at = now()
     where user_id = r.user_id and col = 'quotes' and id = r.id
     returning * into r;
  end if;

  select data into b from public.records where user_id = r.user_id and col = 'settings' and id = 'business';
  b := coalesce(b, '{}'::jsonb);

  return jsonb_build_object(
    -- once accepted, show the copy they agreed to, even if the quote is edited later
    'quote', coalesce(r.data->'acceptance'->'quote', r.data->'pub'),
    'number', r.data->>'number',
    'status', r.data->>'status',
    'acceptedOn', r.data->>'acceptedOn',
    'acceptedBy', r.data->'acceptance'->>'name',
    'acceptedAt', r.data->'acceptance'->>'at',
    'startEarly', r.data->'acceptance'->'startEarly',
    'photos', r.data->'acceptance'->'photos',
    'declinedOn', r.data->>'declinedOn',
    'questions', jsonb_array_length(coalesce(r.data->'messages', '[]'::jsonb)),
    'today', public.uk_today(),
    'business', jsonb_build_object(
      'name', coalesce(b->>'name', 'CTM Exterior Cleaning'),
      'owner', b->>'owner', 'phone', b->>'phone', 'email', b->>'email',
      'website', b->>'website', 'address', b->>'address', 'logo', b->>'logo',
      'vatNo', b->>'vatNo', 'bankName', b->>'bankName', 'sortCode', b->>'sortCode', 'accountNo', b->>'accountNo'));
end;
$$;

-- The customer's answer: what = 'accept', 'decline' or 'question'.
-- On accept, early = they asked for work to start inside their 14-day cancellation period,
-- photos = they're happy for before/after photos to be used in marketing.
drop function if exists public.quote_respond(text, text, text, text, boolean);
create or replace function public.quote_respond(qt text, what text, name text default '', message text default '',
  agreed boolean default false, early boolean default false, photos boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  r public.records;
  nm text := left(btrim(coalesce(name, '')), 120);
  msg text := left(btrim(coalesce(message, '')), 2000);
  hdr json;
  info jsonb;
  terms jsonb;
  st text;
  patch jsonb;
begin
  if length(coalesce(qt, '')) < 24 then return jsonb_build_object('error', 'This link isn''t working.'); end if;
  select * into r from public.records where col = 'quotes' and data->>'shareToken' = qt limit 1;
  if not found or r.data->'pub' is null then return jsonb_build_object('error', 'This link isn''t working any more.'); end if;

  st := coalesce(r.data->>'status', 'draft');
  terms := coalesce(r.data->'pub'->'terms', '[]'::jsonb);
  begin hdr := current_setting('request.headers', true)::json; exception when others then hdr := null; end;
  info := jsonb_build_object('at', now(), 'name', nm,
    'ip', btrim(split_part(coalesce(hdr->>'x-forwarded-for', ''), ',', 1)),
    'device', left(coalesce(hdr->>'user-agent', ''), 300));

  if what = 'accept' then
    if st = 'accepted' then return jsonb_build_object('ok', true, 'status', st); end if;
    if nm = '' then return jsonb_build_object('error', 'Please type your name.'); end if;
    if jsonb_array_length(terms) > 0 and not coalesce(agreed, false) then
      return jsonb_build_object('error', 'Please tick to agree to the terms and conditions.');
    end if;
    if coalesce(r.data->'pub'->>'validUntil', '9999') < public.uk_today() then
      return jsonb_build_object('error', 'This quote has expired. Please ask us for an updated price.');
    end if;
    patch := jsonb_build_object('status', 'accepted', 'acceptedOn', public.uk_today(),
      'acceptance', info || jsonb_build_object('agreed', coalesce(agreed, false), 'total', r.data->'pub'->'total',
        'terms', (select coalesce(jsonb_agg(t->>'title'), '[]'::jsonb) from jsonb_array_elements(terms) t),
        'startEarly', coalesce(early, false), 'photos', coalesce(photos, false),
        -- the exact quote and terms wording they saw, kept as the record of what was agreed
        'quote', r.data->'pub'));
  elsif what = 'decline' then
    if st = 'accepted' then return jsonb_build_object('error', 'This quote has already been accepted. Please get in touch if you need to change anything.'); end if;
    if st = 'declined' then return jsonb_build_object('ok', true, 'status', st); end if;
    patch := jsonb_build_object('status', 'declined', 'declinedOn', public.uk_today(),
      'decline', info || jsonb_build_object('reason', msg), 'newReply', true);
  elsif what = 'question' then
    if msg = '' then return jsonb_build_object('error', 'Please type your question.'); end if;
    if jsonb_array_length(coalesce(r.data->'messages', '[]'::jsonb)) >= 20 then
      return jsonb_build_object('error', 'Please call or message us instead.');
    end if;
    patch := jsonb_build_object('messages', coalesce(r.data->'messages', '[]'::jsonb) || jsonb_build_array(info || jsonb_build_object('text', msg)),
      'newReply', true);
  else
    return jsonb_build_object('error', 'Unknown answer.');
  end if;

  update public.records
     set data = data || patch || jsonb_build_object('updatedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         updated_at = now()
   where user_id = r.user_id and col = 'quotes' and id = r.id
   returning * into r;
  return jsonb_build_object('ok', true, 'status', r.data->>'status');
end;
$$;

revoke all on function public.quote_public(text, boolean) from public;
revoke all on function public.quote_respond(text, text, text, text, boolean, boolean, boolean) from public;
grant execute on function public.quote_public(text, boolean) to anon, authenticated;
grant execute on function public.quote_respond(text, text, text, text, boolean, boolean, boolean) to anon, authenticated;

select 'Online quotes are switched on.' as "Done";
