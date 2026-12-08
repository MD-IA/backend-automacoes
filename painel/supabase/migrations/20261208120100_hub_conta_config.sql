-- Função que o hub de automações chama (com a chave service_role) para montar a configuração de uma conta.
-- O webhook leva só conta_id + automation_id; prontuário, tokens e variáveis saem daqui, na hora da execução.
create or replace function public.hub_conta_config(p_conta_id text, p_automation_id text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  c      public.user_configs%rowtype;
  v_auto jsonb;
  v_vars jsonb := '{}'::jsonb;
  r      record;
begin
  select * into c from public.user_configs where conta_id = p_conta_id limit 1;
  if not found then
    return null;
  end if;

  if p_automation_id is not null then
    select jsonb_build_object('id', a.id, 'name', a.name)
      into v_auto
      from public.automations a
     where a.id::text = p_automation_id;

    if jsonb_typeof(c.automation_variables -> p_automation_id) = 'object' then
      for r in select key, value #>> '{}' as val from jsonb_each(c.automation_variables -> p_automation_id) loop
        v_vars := v_vars || jsonb_build_object(
          r.key,
          case when r.val = '__vault__'
               then public.get_config_secret(p_conta_id, 'var:' || p_automation_id || ':' || r.key)
               else r.val end);
      end loop;
    end if;
  end if;

  return jsonb_build_object(
    'conta_id',            c.conta_id,
    'prontuario_type',     c.prontuario_type,
    'api_token',           nullif(btrim(coalesce(public.get_config_secret(p_conta_id, 'prontuario'), c.api_token)), ''),
    'crm_api_token',       nullif(btrim(coalesce(public.get_config_secret(p_conta_id, 'crm'), c.crm_api_token)), ''),
    'amplimed_identifier', nullif(btrim(c.amplimed_identifier), ''),
    'active_automations',  coalesce(to_jsonb(c.active_automations), '[]'::jsonb),
    'variables',           v_vars,
    'automation',          v_auto
  );
end;
$$;

revoke all on function public.hub_conta_config(text, text) from public, anon, authenticated;
grant execute on function public.hub_conta_config(text, text) to service_role;

comment on function public.hub_conta_config(text, text) is
  'Configuração de uma conta para o hub de automações (prontuário, tokens do Vault, variáveis). Só service_role.';
