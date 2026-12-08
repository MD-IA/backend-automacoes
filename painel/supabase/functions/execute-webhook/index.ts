// execute-webhook: chamado pelo botão "Executar" do painel e pelo check-scheduled-automations.
// - URL do hub (mesma origem de HUB_URL): POST só com { conta_id, automation_id, origem } e o header
//   x-webhook-secret. O hub busca prontuário, tokens e variáveis no Supabase (hub_conta_config).
// - Qualquer outra URL (n8n): exatamente como antes.
// Secrets da função: HUB_URL (ex.: https://sync.seudominio.com.br) e HUB_WEBHOOK_SECRET (o WEBHOOK_SECRET do hub).

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const HUB_URL = Deno.env.get('HUB_URL') ?? '';
const HUB_WEBHOOK_SECRET = Deno.env.get('HUB_WEBHOOK_SECRET') ?? '';

function isHub(url: string): boolean {
  if (!HUB_URL) return false;
  try {
    return new URL(url).origin === new URL(HUB_URL).origin;
  } catch {
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const {
      webhook_url, conta_id, automation_id, api_token, crm_api_token,
      webhook_method = 'GET', variables = {}, webhook_name = null, prontuario_type = null,
      origem = 'manual',
    } = await req.json();

    if (!webhook_url) {
      throw new Error('webhook_url is required');
    }

    let webhookResponse: Response;

    if (isHub(webhook_url)) {
      // ───── hub de automações ─────
      if (!HUB_WEBHOOK_SECRET) throw new Error('Secret HUB_WEBHOOK_SECRET não configurado na edge function');
      console.log(`Hub: ${webhook_url} conta_id=${conta_id} automation_id=${automation_id} origem=${origem}`);
      webhookResponse = await fetch(webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': HUB_WEBHOOK_SECRET },
        body: JSON.stringify({ conta_id, automation_id, origem }),
      });
    } else if (webhook_method === 'GET') {
      // ───── n8n (como antes) ─────
      const url = new URL(webhook_url);
      url.searchParams.append('conta_id', conta_id);
      url.searchParams.append('automation_id', automation_id);
      if (api_token) url.searchParams.append('api_token', api_token);
      if (crm_api_token) url.searchParams.append('crm_api_token', crm_api_token);
      Object.entries(variables).forEach(([key, value]) => url.searchParams.append(key, String(value)));
      console.log(`Calling webhook with GET: ${webhook_url} for conta_id: ${conta_id}`);
      webhookResponse = await fetch(url.toString(), { method: 'GET', headers: { 'Content-Type': 'application/json' } });
    } else {
      console.log(`Calling webhook with ${webhook_method}: ${webhook_url} for conta_id: ${conta_id}`);
      webhookResponse = await fetch(webhook_url, {
        method: webhook_method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conta_id,
          automation_id,
          ...(api_token && { api_token }),
          ...(crm_api_token && { crm_api_token }),
          ...(webhook_name && { webhook_name }),
          ...(prontuario_type && { prontuario_type }),
          ...variables,
        }),
      });
    }

    console.log(`Webhook response status: ${webhookResponse.status}`);
    const responseData = await webhookResponse.text();

    if (!webhookResponse.ok) {
      throw new Error(`Webhook failed with status ${webhookResponse.status}: ${responseData}`);
    }

    return new Response(
      JSON.stringify({ success: true, message: 'Webhook executed successfully', data: responseData }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 },
    );
  } catch (error) {
    console.error('Error executing webhook:', error);
    const errorMessage = error instanceof Error ? error.message : 'Unknown error occurred';
    return new Response(
      JSON.stringify({ success: false, error: errorMessage }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 },
    );
  }
});
