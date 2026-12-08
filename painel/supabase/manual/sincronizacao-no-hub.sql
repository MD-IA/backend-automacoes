-- Aponta a automação "Sincronização de Contatos" para o hub. Rode SÓ depois que:
--   1) o hub estiver no ar (troque https://SEU-HUB pelo endereço dele) e
--   2) as edge functions já mandarem o header x-webhook-secret para o hub.
-- MedX continua no n8n: o hub ainda não sincroniza MedX.
-- O caminho /webhook/sincronizar-pacientes descobre o prontuário pela configuração da conta
-- (Feegow, Amplimed, All4Clinic e AsaSaúde). Por isso ele também vai no webhook genérico:
-- contas AsaSaúde, que hoje não têm webhook nenhum, passam a funcionar.

-- Guarde como está hoje, para poder voltar:
select id, webhook_generic, webhook_feegow, webhook_medx, custom_webhooks
  from public.automations where id = 'eccc9d08-efe8-4d77-a61a-5cc01698be60';

update public.automations
   set webhook_generic = 'https://SEU-HUB/webhook/sincronizar-pacientes',
       webhook_feegow  = 'https://SEU-HUB/webhook/sincronizar-pacientes',
       custom_webhooks = '[{"name":"Amplimed","url":"https://SEU-HUB/webhook/sincronizar-pacientes"},
                           {"name":"All4Clinic","url":"https://SEU-HUB/webhook/sincronizar-pacientes"}]'::jsonb
 where id = 'eccc9d08-efe8-4d77-a61a-5cc01698be60';
-- webhook_medx fica como está (n8n).

-- Para voltar ao n8n:
-- update public.automations
--    set webhook_generic = null,
--        webhook_feegow  = 'https://n8nwebhook.mdia.com.br/webhook/importacao-fgw',
--        custom_webhooks = '[{"url":"https://n8nwebhook.mdia.com.br/webhook/importacao-amplimed","name":"Amplimed"},
--                            {"url":"https://n8nwebhook.mdia.com.br/webhook/importacao-all4clinic","name":"All4Clinic"}]'::jsonb
--  where id = 'eccc9d08-efe8-4d77-a61a-5cc01698be60';
