import { config } from './config.js';
import { createLogger } from './logger.js';
import { createPlatform } from './platform/platform.js';
import { createApp } from './server.js';

const log = createLogger({ app: 'automacoes' });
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
  await platform.stop();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
