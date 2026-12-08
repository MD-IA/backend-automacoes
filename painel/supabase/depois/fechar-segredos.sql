-- NÃO RODAR AINDA. Pode quebrar automações do n8n que leem os tokens em user_configs ou chamam
-- get_config_secret/get_app_secret com a chave pública. Só depois de conferir os workflows do n8n.

-- 1) Segurança: as funções que leem/gravam o Vault são SECURITY DEFINER no schema public.
--    No Supabase, função nova em public pode ser executada por anon e authenticated por padrão:
--    com a chave publishable (que está no JavaScript do painel e no cron), qualquer pessoa chamaria
--    /rest/v1/rpc/get_config_secret ou get_app_secret e leria tokens do Vault.
--    Depois disto, só a service_role (edge functions e hub) pode chamá-las.
revoke execute on function public.get_config_secret(text, text) from public, anon, authenticated;
revoke execute on function public.get_app_secret(text) from public, anon, authenticated;
revoke execute on function public.set_config_secret(text, text, text) from public, anon, authenticated;
grant execute on function public.get_config_secret(text, text) to service_role;
grant execute on function public.get_app_secret(text) to service_role;
grant execute on function public.set_config_secret(text, text, text) to service_role;

-- 2) Tokens que ainda estão em texto puro em user_configs (contas salvas antes do gatilho existir).
--    O UPDATE "sem mudança" faz o gatilho user_configs_tokens_to_vault mover os tokens para o Vault
--    e limpar as colunas. Não muda nenhum valor de configuração.
update public.user_configs
   set api_token = api_token
 where coalesce(btrim(api_token), '') <> ''
    or coalesce(btrim(crm_api_token), '') <> '';
