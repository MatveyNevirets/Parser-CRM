begin;

create table private.parser_pairing_codes (
  code_hash bytea primary key,
  workspace_id uuid not null,
  user_id uuid not null,
  origin text not null,
  expires_at timestamptz not null,
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);
alter table private.parser_pairing_codes enable row level security;
revoke all on private.parser_pairing_codes from public, anon, authenticated;

create function public.crm_issue_parser_pairing(p_workspace_id uuid, p_origin text) returns text
language plpgsql security definer set search_path = '' as $$
declare code text;
begin
  perform private.crm_require_admin(p_workspace_id);
  if p_origin is null or length(p_origin) > 255 or
    (p_origin !~ '^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$'
      and p_origin !~ '^http://(localhost|127[.]0[.]0[.]1):[0-9]{1,5}$') then
    raise exception 'Некорректный адрес CRM.' using errcode = '22023';
  end if;
  delete from private.parser_pairing_codes where expires_at <= statement_timestamp();
  code := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into private.parser_pairing_codes(code_hash, workspace_id, user_id, origin, expires_at)
  values (sha256(convert_to(code, 'UTF8')), p_workspace_id, auth.uid(), p_origin, statement_timestamp() + interval '2 minutes');
  return code;
end;
$$;

create function public.crm_consume_parser_pairing(p_code text, p_origin text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare ticket private.parser_pairing_codes;
begin
  if p_code is null or p_code !~ '^[a-f0-9]{64}$' or p_origin is null or length(p_origin) > 255 then return null; end if;
  delete from private.parser_pairing_codes
  where code_hash = sha256(convert_to(p_code, 'UTF8')) and origin = p_origin and expires_at > statement_timestamp()
  returning * into ticket;
  if not found or not exists (
    select 1 from private.crm_workspace_roles r
    where r.workspace_id = ticket.workspace_id and r.user_id = ticket.user_id and r.role = 'admin'
  ) then return null; end if;
  return jsonb_build_object('workspace_id', ticket.workspace_id, 'user_id', ticket.user_id);
end;
$$;

revoke all on function public.crm_issue_parser_pairing(uuid, text), public.crm_consume_parser_pairing(text, text)
  from public, anon, authenticated;
grant execute on function public.crm_issue_parser_pairing(uuid, text) to authenticated;
grant execute on function public.crm_consume_parser_pairing(text, text) to anon;

commit;
