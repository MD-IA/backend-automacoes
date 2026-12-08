import { config } from './config.js';
import { createLogger } from './logger.js';
import { createPlatform } from './platform/platform.js';
import { createApp } from './server.js';
import { setTrustedProxies, TrustedProxies } from './server-util.js';

const log = createLogger({ app: 'automacoes' });
setTrustedProxies(new TrustedProxies(config.trustedProxies));
const platform = await createPlatform({ log });
const server = createApp({ platform, webhookSecret: config.webhookSecret });

if (!config.webhookSecret) log.warn('WEBHOOK_SECRET não definido: /webhook/*, /sync e /jobs/* aceitam chamadas sem autenticação');
if (!config.appSecretKey) log.warn('APP_SECRET_KEY não definida: Conexões (credenciais guardadas) ficam indisponíveis');

platform.start();
server.listen(config.port, () => log.info('Servidor no ar', { porta: config.port, banco: `${config.dataDir}/app.db` }));

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info('Encerrando', { signal });
  server.close();
  try {
    await platform.stop();
  } catch (e) {
    log.error('Falha ao encerrar', { erro: e instanceof Error ? e.message : String(e) });
  }
  if (signal !== 'uncaughtException') process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// Uma promise rejeitada sem tratamento é bug, mas não motivo para derrubar todas as execuções em andamento
process.on('unhandledRejection', (e) => log.error('Promise rejeitada sem tratamento', { erro: e instanceof Error ? (e.stack ?? e.message) : String(e) }));
// Exceção não capturada deixa o processo em estado desconhecido: encerra com graça e sai com erro (o Docker reinicia)
process.on('uncaughtException', (e) => {
  log.error('Exceção não capturada: reiniciando', { erro: e.stack ?? e.message });
  const force = setTimeout(() => process.exit(1), 30_000);
  force.unref();
  void shutdown('uncaughtException').finally(() => process.exit(1));
});
