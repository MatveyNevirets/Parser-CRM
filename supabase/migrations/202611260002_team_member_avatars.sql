begin;

create or replace function public.crm_team_members(p_workspace_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform private.crm_require_owner(p_workspace_id);
  with outreach as (
    select f.created_by, sum(f.amount) as total,
      max(f.occurred_at) filter (where f.is_event) as last_activity,
      sum(f.amount) filter (where f.occurred_at >= (p.today::timestamp at time zone p.zone)
        and f.occurred_at < ((p.today + 1)::timestamp at time zone p.zone)) as today
    from private.crm_activity_facts(p_workspace_id, null) f cross join private.crm_periods() p
    group by f.created_by
  ), earnings as (
    select user_id, sum(amount_kopecks) as total from private.crm_earnings
    where workspace_id = p_workspace_id group by user_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', u.id, 'login', coalesce(nullif(u.email, ''), nullif(u.phone, ''), 'Аккаунт'),
      'today', coalesce(o.today, 0), 'total', coalesce(o.total, 0),
      'earnings', coalesce(e.total, 0), 'last_activity', o.last_activity, 'avatar_url', avatar.url)), '[]'::jsonb)
    into result
  from public.workspace_members m join auth.users u on u.id = m.user_id
    left join outreach o on o.created_by = u.id left join earnings e on e.user_id = u.id
    left join lateral (
      select btrim(candidate.value #>> '{}') as url
      from (values (1, u.raw_user_meta_data->'avatar_url'), (2, u.raw_user_meta_data->'picture')) candidate(priority, value)
      where jsonb_typeof(candidate.value) = 'string'
        and length(candidate.value #>> '{}') <= 2048
        and btrim(candidate.value #>> '{}') ~* '^https://[^/?#@[:space:]]+([/?#][^[:space:]]*)?$'
      order by candidate.priority
      limit 1
    ) avatar on true
  where m.workspace_id = p_workspace_id;
  return result;
end;
$$;

commit;
