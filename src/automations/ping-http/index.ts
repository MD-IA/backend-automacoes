import { z } from 'zod';
import { defineAutomation } from '../../platform/automation.js';

/**
 * Automação MÍNIMA, sem relação nenhuma com pacientes: confere se uma URL responde como esperado.
 * Serve como exemplo do contrato e para provar que a plataforma é neutra. Use-a como modelo.
 */
export default defineAutomation({
  id: 'ping-http',
  name: 'Verificar URL (ping)',
  description: 'Faz um GET na URL configurada e confere o status. Exemplo mínimo de automação.',
  version: '1.0.0',
  input: z.object({ url: z.string().url().optional().meta({ title: 'URL', description: 'Vazio = usa a URL da instância.' }) }),
  config: z.object({ url: z.string().url().optional().meta({ title: 'URL a verificar' }), statusEsperado: z.number().int().min(100).max(599).default(200).meta({ title: 'Status esperado', description: 'Código HTTP que significa "está tudo bem".' }) }),
  triggers: { schedule: true },
  concurrency: { key: ({ instanceId, input }) => instanceId ?? input.url ?? 'avulso' },
  timeoutMs: 60_000,

  async run(ctx) {
    const url = ctx.input.url ?? ctx.config.url;
    if (!url) throw new Error('Informe a URL (na entrada ou na config da instância)');
    // A URL vem de quem configura a instância: não pode virar porta para a rede interna (SSRF),
    // nem seguir redirecionamento para lá. 3xx é resposta válida (conferida contra statusEsperado).
    const res = await ctx.step('Chamar a URL', () => ctx.http.request({ url, blockPrivateNetwork: true, redirect: 'manual' }));
    const ok = res.status === ctx.config.statusEsperado;
    ctx.item(url, ok ? 'ok' : 'failed', { label: url, detail: `status ${res.status}`, error: ok ? undefined : `esperado ${ctx.config.statusEsperado}` });
    return { status: ok ? 'ok' : 'partial', summary: { url, status: res.status } };
  },
});
