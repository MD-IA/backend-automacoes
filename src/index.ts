import { config } from './config.js';
import { JobRunner } from './jobs.js';
import { createLogger } from './logger.js';
import { createApp } from './server.js';

const log = createLogger({ app: 'sync-contatos' });
const runner = new JobRunner(log);
const server = createApp({ runner, webhookSecret: config.webhookSecret });

if (!config.webhookSecret) log.warn('WEBHOOK_SECRET não definido: o webhook aceita chamadas sem autenticação');

server.listen(config.port, () => log.info('Servidor no ar', { porta: config.port }));

const shutdown = async (signal: string) => {
  log.info('Encerrando', { signal });
  server.close();
  await runner.shutdown();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
