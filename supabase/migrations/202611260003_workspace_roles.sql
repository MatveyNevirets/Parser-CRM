begin;

alter table public.workspace_members add column role text not null default 'employee'
  check (role in ('admin', 'employee'));

update public.workspace_members m set role = 'admin'
from public.workspaces w where w.id = m.workspace_id and w.owner_id = m.user_id;

create trigger touch_membership_role_activity after update of role on public.workspace_members
  for each row when (old.role is distinct from new.role)
  execute function private.touch_crm_activity();

create or replace function public.create_workspace(team_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare actor uuid := auth.uid(); team uuid;
begin
  if actor is null then raise exception 'Сначала войдите в аккаунт.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(actor::text, 0));
  select workspace_id into team from public.workspace_members where user_id = actor;
  if team is not null then return team; end if;
  if length(trim(team_name)) not between 1 and 100 or team_name is null then
    raise exception 'Название команды должно содержать от 1 до 100 символов.';
  end if;
  insert into public.workspaces(name, owner_id) values(trim(team_name), actor) returning id into team;
  insert into public.workspace_members(workspace_id, user_id, role) values(team, actor, 'admin');
  return team;
end;
$$;

create view private.crm_workspace_roles as
  select m.workspace_id, m.user_id, case when m.user_id = w.owner_id then 'admin' else m.role end as role
  from public.workspace_members m join public.workspaces w on w.id = m.workspace_id;

revoke all on private.crm_workspace_roles from public, anon, authenticated;

create function public.crm_my_workspace_role(p_workspace_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select r.role from private.crm_workspace_roles r
  where r.workspace_id = p_workspace_id and r.user_id = auth.uid();
$$;

create function private.crm_is_admin(team uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(public.crm_my_workspace_role(team) = 'admin', false);
$$;

create function private.crm_require_admin(team uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.crm_require_member(team);
  if not private.crm_is_admin(team) then
    raise exception 'Действие доступно администратору.' using errcode = '42501';
  end if;
end;
$$;

-- Older analytics functions use this guard for access to administrative screens.
create or replace function private.crm_require_owner(team uuid) returns void
language sql stable security definer set search_path = '' as $$
  select private.crm_require_admin(team);
$$;

create function public.crm_set_workspace_member_role(p_workspace_id uuid, p_user_id uuid, p_role text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.crm_require_member(p_workspace_id);
  if not private.crm_is_owner(p_workspace_id) then
    raise exception 'Менять роли может только владелец команды.' using errcode = '42501';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'Роль владельца команды изменить нельзя.' using errcode = '22023';
  end if;
  if p_role is null or p_role not in ('admin', 'employee') then
    raise exception 'Выберите допустимую роль.' using errcode = '22023';
  end if;
  update public.workspace_members set role = p_role
  where workspace_id = p_workspace_id and user_id = p_user_id;
  if not found then raise exception 'Участник не найден в команде.' using errcode = '42501'; end if;
end;
$$;

revoke all on function private.crm_is_admin(uuid), private.crm_require_admin(uuid),
  public.crm_my_workspace_role(uuid), public.crm_set_workspace_member_role(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.crm_my_workspace_role(uuid),
  public.crm_set_workspace_member_role(uuid, uuid, text) to authenticated;

create or replace function public.crm_employee_activity(p_workspace_id uuid, p_user_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare profile jsonb;
begin
  perform private.crm_require_member(p_workspace_id);
  if p_user_id is distinct from auth.uid() then
    perform private.crm_require_admin(p_workspace_id);
  end if;
  select jsonb_build_object('id', u.id, 'login', coalesce(nullif(u.email, ''), nullif(u.phone, ''), 'Аккаунт'),
    'created_at', u.created_at, 'role', r.role, 'is_admin', r.role = 'admin')
    into profile
  from private.crm_workspace_roles r join auth.users u on u.id = r.user_id
  where r.workspace_id = p_workspace_id and r.user_id = p_user_id;
  if not found then raise exception 'Сотрудник не найден в команде.' using errcode = '42501'; end if;
  return private.crm_activity(p_workspace_id, p_user_id, true) || jsonb_build_object('profile', profile);
end;
$$;

create or replace function public.crm_team_activity(p_workspace_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  report jsonb;
  reconciliation jsonb;
begin
  perform private.crm_require_member(p_workspace_id);
  report := private.crm_activity(p_workspace_id, null, private.crm_is_admin(p_workspace_id));
  select jsonb_build_object('cutoff', r.cutoff, 'additional', greatest(0, r.confirmed_total - (
    select coalesce(sum(f.amount), 0) from private.crm_activity_facts(p_workspace_id, null) f
    where f.occurred_at <= r.cutoff
  ))) into reconciliation from private.crm_outreach_reconciliation r where r.workspace_id = p_workspace_id;
  return report || jsonb_build_object('reconciliation', reconciliation);
end;
$$;

create or replace function public.crm_team_members(p_workspace_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform private.crm_require_admin(p_workspace_id);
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
      'role', r.role,
      'today', coalesce(o.today, 0), 'total', coalesce(o.total, 0),
      'earnings', coalesce(e.total, 0), 'last_activity', o.last_activity, 'avatar_url', avatar.url)), '[]'::jsonb)
    into result
  from private.crm_workspace_roles r join auth.users u on u.id = r.user_id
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
  where r.workspace_id = p_workspace_id;
  return result;
end;
$$;

commit;
