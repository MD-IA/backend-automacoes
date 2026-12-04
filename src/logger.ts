import type { Logger } from './types.js';

/** Log em JSON por linha. Regra do projeto: nunca logar nome, telefone, CPF ou tokens. */
export function createLogger(base: Record<string, unknown> = {}, toStderr = false): Logger {
  const emit = (level: string, msg: string, extra?: Record<string, unknown>) => {
    const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...base, ...extra });
    (toStderr || level === 'error' ? console.error : console.log)(line);
  };
  return {
    info: (m, e) => emit('info', m, e),
    warn: (m, e) => emit('warn', m, e),
    error: (m, e) => emit('error', m, e),
    child: (fields) => createLogger({ ...base, ...fields }, toStderr),
  };
}

export const silentLogger: Logger = {
  info() {},
  warn() {},
  error() {},
  child() {
    return silentLogger;
  },
};
