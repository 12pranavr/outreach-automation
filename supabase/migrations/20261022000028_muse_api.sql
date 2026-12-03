-- The Muse API (22 Oct): Muse, the research agent in the cloud (connected to Apollo), hands leads in directly
-- instead of the daily file. These functions are only for the muse-api Edge Function (service role). Muse can check,
-- preview, add leads and read their status; it can never send, approve or change anything else.

-- Was this person or company already contacted or blocked? Same checks as the import.
create or replace function muse_check(p_items jsonb) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'email', e, 'company', c,
           'ok', coalesce(lead_block_reason(e::citext, split_part(e, '@', 2)::citext), company_blocked(c)) is null,
           'reason', coalesce(lead_block_reason(e::citext, split_part(e, '@', 2)::citext), company_blocked(c)))), '[]')
    from (select lower(btrim(x ->> 'email')) e, x ->> 'company' c from jsonb_array_elements(p_items) x) s
$$;

-- A test run: the import with every check, plus the Email 1 each accepted lead would get, then everything undone.
create or replace function muse_preview(p_rows jsonb, p_file_date date) returns jsonb
language plpgsql set search_path = public as $$
declare r jsonb; v jsonb := '[]'; a jsonb; rs record;
begin
  begin
    r := import_leads(p_rows, p_file_date, 'muse');
    for a in select * from jsonb_array_elements(r -> 'added_leads') loop
      select * into rs from render_step((a ->> 'id')::uuid, 1);
      v := v || jsonb_build_object('email', a ->> 'email', 'subject', rs.subject, 'body', rs.body,
             'note', 'the sender''s name ([Name]) is filled in when the daily plan picks the account');
    end loop;
    raise exception using errcode = 'P0001', message = jsonb_build_object('result', r - 'added_leads', 'emails', v)::text;
  exception when sqlstate 'P0001' then
    return sqlerrm::jsonb;
  end;
end $$;

-- What happened to Muse's leads: their state now, and every event since a time.
create or replace function muse_status(p_since timestamptz, p_emails text[] default null) returns jsonb
language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'email', l.email, 'company', l.company, 'batch', l.research_batch, 'status', l.status, 'status_reason', l.status_reason,
           'stage', l.stage, 'emails_sent', l.current_step, 'last_sent_at', l.last_sent_at, 'next_due', l.next_due_date,
           'events', (select coalesce(jsonb_agg(jsonb_build_object('type', e.type, 'at', e.occurred_at, 'step', e.step,
                        'summary', e.detail ->> 'summary', 'text', left(e.detail ->> 'text', 2000)) order by e.occurred_at), '[]')
                        from events e where e.lead_id = l.id and e.occurred_at >= p_since
                         and e.type in ('sent', 'reply', 'colleague_reply', 'bounce', 'unsubscribe', 'ooo', 'status_change', 'stage_change')))
           order by l.created_at), '[]')
    from leads l
   where (p_emails is null and l.added_by = 'muse' and (l.updated_at >= p_since or l.created_at >= p_since))
      or (p_emails is not null and l.email = any (p_emails::citext[]))
$$;

revoke execute on function muse_check(jsonb) from public, anon, authenticated;
revoke execute on function muse_preview(jsonb, date) from public, anon, authenticated;
revoke execute on function muse_status(timestamptz, text[]) from public, anon, authenticated;
