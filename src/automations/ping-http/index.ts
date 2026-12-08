import { z } from 'zod';
import { defineAutomation } from '../../platform/automation.js';

/**
 * Automação MÍNIMA, sem relação nenhuma com pacientes: confere se uma URL responde como esperado.
 * Serve como exemplo do contrato e para provar que a plataforma é neutra. Use-a como modelo.
 */
export default defineAutomation({
  id: 'ping-http',
  name: 'Verificar URL (ping)',
  description: 'Faz um GET na URL recebida no webhook (ou a configurada) e confere o status. Exemplo mínimo de automação.',
  version: '1.0.0',
  input: z.object({ url: z.string().url().optional().meta({ title: 'URL', description: 'Vazio = usa a URL configurada na automação.' }) }),
  config: z.object({ url: z.string().url().optional().meta({ title: 'URL a verificar' }), statusEsperado: z.number().int().min(100).max(599).default(200).meta({ title: 'Status esperado', description: 'Código HTTP que significa "está tudo bem".' }) }),
  triggers: { schedule: true },
  concurrency: { key: ({ input, config }) => input.url ?? config.url ?? 'padrao' },
  timeoutMs: 60_000,

  async run(ctx) {
    const url = ctx.input.url ?? ctx.config.url;
    if (!url) throw new Error('Informe a URL (no corpo do webhook ou na configuração da automação)');
    const res = await ctx.step('Chamar a URL', () => ctx.http.request({ url }));
    const ok = res.status === ctx.config.statusEsperado;
    ctx.item(url, ok ? 'ok' : 'failed', { label: url, detail: `status ${res.status}`, error: ok ? undefined : `esperado ${ctx.config.statusEsperado}` });
    return { status: ok ? 'ok' : 'partial', summary: { url, status: res.status } };
  },
});
