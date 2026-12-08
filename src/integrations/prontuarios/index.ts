import { config } from '../../config.js';
import type { Adapter, ProntuarioId } from '../../types.js';
import { all4clinicAdapter } from './all4clinic.js';
import { amplimedAdapter } from './amplimed.js';
import { asasaudeAdapter } from './asasaude.js';
import { feegowAdapter } from './feegow.js';

export function getAdapter(id: ProntuarioId): Adapter {
  switch (id) {
    case 'feegow':
      return feegowAdapter(config.feegowBaseUrl);
    case 'amplimed':
      return amplimedAdapter(config.amplimedBaseUrl);
    case 'all4clinic':
      return all4clinicAdapter(config.all4clinicBaseUrl);
    case 'asasaude':
      return asasaudeAdapter(config.asasaudeBaseUrl, undefined, { lookbackDays: config.asasaudeLookbackDays, lookaheadDays: config.asasaudeLookaheadDays });
  }
}

export const PRONTUARIO_IDS: readonly ProntuarioId[] = ['feegow', 'amplimed', 'all4clinic', 'asasaude'];

export const isProntuarioId = (v: unknown): v is ProntuarioId => typeof v === 'string' && (PRONTUARIO_IDS as readonly string[]).includes(v);

/** Paths dos webhooks antigos do n8n, para o Painel só trocar o host. */
export const LEGACY_WEBHOOK_PATHS: Record<string, ProntuarioId> = {
  'importacao-fgw': 'feegow',
  'importacao-amplimed': 'amplimed',
  'importacao-all4clinic': 'all4clinic',
  'importacao-asasaude': 'asasaude',
};
