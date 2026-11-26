begin;

alter table public.leads add column has_contact_history boolean not null default false;
alter table public.lead_calls
  add column follow_up_at timestamptz,
  add column returned_to_all boolean not null default false;

-- Apply historical results when the lead is still in the queue and has not been edited since the call.
with latest_call as (
  select distinct on (lead_id) lead_id, outcome, occurred_at, created_at
  from public.lead_calls where outcome is not null
  order by lead_id, occurred_at desc, created_at desc, id desc
)
update public.leads l
set status = case c.outcome
      when 'rejected' then 'rejected'
      when 'interested' then 'inProgress'
      when 'offer_sent' then 'offer'
      else l.status
    end,
    manually_queued_for_calls = false,
    excluded_from_automatic_calls = l.status = 'waiting'
      and c.outcome in ('no_answer', 'call_later')
      and (l.next_action_at is null or l.next_action_at <= c.occurred_at),
    has_contact_history = true
from latest_call c
where l.id = c.lead_id and not l.is_deleted and l.archived_at is null
  and l.updated_at <= c.created_at
  and (l.manually_queued_for_calls or (l.status = 'waiting' and not l.excluded_from_automatic_calls));

update public.leads l set has_contact_history = true
where not l.has_contact_history and l.id in (
  select lead_id from public.lead_calls
  union
  select lead_id from public.lead_outreach
);

drop function public.save_lead_call(uuid, uuid, timestamptz, text, text, text, text, text, integer, text);
create function public.save_lead_call(
  p_lead_id uuid, p_id uuid, p_occurred_at timestamptz, p_outcome text,
  p_went_well text, p_went_poorly text, p_notes text,
  p_audio_mime text, p_audio_duration integer, p_audio_base64 text,
  p_version integer default null, p_follow_up_at timestamptz default null,
  p_return_to_all boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  lead public.leads;
  actor uuid := auth.uid();
  inserted uuid;
  audio_content bytea;
  in_queue boolean;
  next_status text;
  return_to_all boolean := p_return_to_all is true;
  leave_queue boolean := return_to_all;
  has_call boolean := p_outcome is not null or p_audio_base64 is not null
    or concat(trim(p_went_well), trim(p_went_poorly), trim(p_notes)) <> '';
  needs_follow_up boolean := coalesce(p_outcome in ('no_answer', 'call_later'), false);
begin
  select * into lead from public.leads where id = p_lead_id and not is_deleted for update;
  if not found or actor is null or not private.is_member(lead.workspace_id) then
    raise exception 'Карточка недоступна.' using errcode = '42501';
  end if;
  if (p_audio_mime is null) <> (p_audio_base64 is null)
    or (p_audio_mime is null and p_audio_duration is not null)
    or (not has_call and not return_to_all) then
    raise exception 'Укажите результат, заметки или прикрепите аудио.' using errcode = '22023';
  end if;
  if p_audio_base64 is not null then
    audio_content := private.checked_call_audio(p_audio_mime, p_audio_base64);
  end if;

  if has_call then
    insert into public.lead_calls(id, workspace_id, lead_id, created_by, occurred_at, outcome,
      went_well, went_poorly, notes, audio_mime, audio_duration_seconds, follow_up_at, returned_to_all)
    values (p_id, lead.workspace_id, p_lead_id, actor, p_occurred_at, p_outcome,
      p_went_well, p_went_poorly, p_notes, p_audio_mime, p_audio_duration, p_follow_up_at, return_to_all)
    on conflict (id) do nothing returning id into inserted;
    if inserted is null then
      if not exists (
        select 1 from public.lead_calls c left join private.lead_call_audio a on a.call_id = c.id
        where c.id = p_id and c.lead_id = p_lead_id and c.created_by = actor
          and c.occurred_at = p_occurred_at and c.outcome is not distinct from p_outcome
          and c.went_well = p_went_well and c.went_poorly = p_went_poorly and c.notes = p_notes
          and c.follow_up_at is not distinct from p_follow_up_at and c.returned_to_all = return_to_all
          and (audio_content is null or (c.audio_mime = p_audio_mime
            and c.audio_duration_seconds is not distinct from p_audio_duration and a.content = audio_content))
      ) then
        raise exception 'Этот звонок уже сохранён с другими данными. Проверьте историю.' using errcode = '23505';
      end if;
      return to_jsonb(lead);
    end if;
  end if;

  in_queue := lead.archived_at is null and lead.status <> 'rejected' and (lead.manually_queued_for_calls
    or (lead.status = 'waiting' and not lead.excluded_from_automatic_calls
      and (lead.next_action_at is null or lead.next_action_at <= now())));
  if not has_call and return_to_all and not in_queue then
    return to_jsonb(lead);
  end if;
  -- The original RPC also allows historical entries outside the call queue.
  if p_version is not null and (lead.version <> p_version or not in_queue) then
    raise exception 'Карточка изменилась или вышла из прозвона. Обновите список и откройте её снова.';
  end if;
  if (needs_follow_up and p_version is not null and p_follow_up_at is null)
    or (p_follow_up_at is not null and (not needs_follow_up or not isfinite(p_follow_up_at)
      or p_follow_up_at <= greatest(now(), p_occurred_at))) then
    raise exception 'Укажите время перезвона позже текущего времени и времени звонка.' using errcode = '22023';
  end if;

  if audio_content is not null then
    insert into private.lead_call_audio(call_id, content) values (p_id, audio_content);
  end if;
  next_status := lead.status;
  if in_queue and p_outcome is not null then
    next_status := case p_outcome
      when 'rejected' then 'rejected'
      when 'interested' then 'inProgress'
      when 'offer_sent' then 'offer'
      else case when p_follow_up_at is not null then 'waiting' else lead.status end
    end;
    leave_queue := true;
  end if;
  update public.leads set
    status = next_status,
    manually_queued_for_calls = lead.manually_queued_for_calls and not leave_queue,
    excluded_from_automatic_calls = case
      when p_follow_up_at is not null then false
      when leave_queue then next_status = 'waiting'
      else lead.excluded_from_automatic_calls
    end,
    next_action_at = coalesce(p_follow_up_at, lead.next_action_at),
    has_contact_history = lead.has_contact_history or has_call
  where id = p_lead_id returning * into lead;
  return to_jsonb(lead);
end;
$$;

drop function public.mark_mailing_message(uuid, uuid, integer);
create function public.mark_mailing_message(p_lead_id uuid, p_id uuid, p_version integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  lead public.leads;
  actor uuid := auth.uid();
begin
  select * into lead from public.leads where id = p_lead_id for update;
  if not found or actor is null or not private.is_member(lead.workspace_id) then
    raise exception 'Карточка недоступна.' using errcode = '42501';
  end if;
  if exists (select 1 from public.lead_outreach where id = p_id and lead_id = p_lead_id
    and created_by = actor and kind = 'telegram_message') then
    return to_jsonb(lead);
  end if;
  if lead.version is distinct from p_version or lead.is_deleted or lead.archived_at is not null
    or lead.status <> 'newLead' or lead.priority <> 'normal' or lead.manually_queued_for_calls
    or lead.has_contact_history then
    raise exception 'Карточка изменилась или вышла из рассылки. Обновите список и откройте её снова.';
  end if;
  perform public.log_lead_outreach(p_lead_id, p_id, 'telegram_message');
  update public.leads set status = 'inProgress', has_contact_history = true where id = p_lead_id returning * into lead;
  return to_jsonb(lead);
end;
$$;

revoke all on function public.save_lead_call(uuid, uuid, timestamptz, text, text, text, text, text, integer, text, integer, timestamptz, boolean),
  public.mark_mailing_message(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function public.save_lead_call(uuid, uuid, timestamptz, text, text, text, text, text, integer, text, integer, timestamptz, boolean),
  public.mark_mailing_message(uuid, uuid, integer) to authenticated;

create or replace function public.crm_sales_statistics(p_workspace_id uuid) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with leads as (
    select id, status, priority, archived_at, manually_queued_for_calls, excluded_from_automatic_calls,
      next_action_at, has_contact_history
    from public.leads where workspace_id = p_workspace_id and not is_deleted
  ), queues as (
    select *, archived_at is null and status <> 'rejected' and (manually_queued_for_calls
      or (status = 'waiting' and not excluded_from_automatic_calls and (next_action_at is null or next_action_at <= now()))) as in_calls,
      archived_at is null and priority = 'normal' and status = 'newLead' as new_normal
    from leads
  ), calls as (
    select c.lead_id, c.outcome, c.occurred_at, c.created_at, c.id
    from public.lead_calls c join leads l on l.id = c.lead_id
    where c.workspace_id = p_workspace_id and c.outcome is not null
  ), latest_call as (
    select distinct on (lead_id) lead_id, outcome from calls
    order by lead_id, occurred_at desc, created_at desc, id
  ), outreach as (
    select o.lead_id, o.kind from public.lead_outreach o join leads l on l.id = o.lead_id
    where o.workspace_id = p_workspace_id
  )
  select jsonb_build_object(
    'total', count(*) filter (where new_normal),
    'mailing', count(*) filter (where new_normal and not in_calls and not has_contact_history),
    'calls_queue', count(*) filter (where in_calls),
    'archived', count(*) filter (where archived_at is not null),
    'rejected_or_hidden', count(*) filter (where archived_at is not null or status = 'rejected'
      or id in (select lead_id from latest_call where outcome = 'rejected')),
    'messaged', (select count(distinct lead_id) from outreach),
    'offers', (select count(*) from outreach where kind = 'telegram_offer')
      + (select count(*) from calls where outcome = 'offer_sent'),
    'waiting', count(*) filter (where status = 'waiting'),
    'calls_made', (select count(*) from calls),
    'interested', (select count(distinct lead_id) from calls where outcome = 'interested')
  ) from queues;
$$;

commit;
