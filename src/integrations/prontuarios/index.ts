import { config } from '../../config.js';
import type { Adapter, ProntuarioId } from '../../types.js';
import { all4clinicAdapter } from './all4clinic.js';
import { amplimedAdapter } from './amplimed.js';
import { asasaudeAdapter } from './asasaude.js';
import { feegowAdapter } from './feegow.js';

export interface AdapterOptions {
  /** Header `identifier` da Amplimed (vem de user_configs.amplimed_identifier). */
  amplimedIdentifier?: string | null;
}

export function getAdapter(id: ProntuarioId, o: AdapterOptions = {}): Adapter {
  switch (id) {
    case 'feegow':
      return feegowAdapter(config.feegowBaseUrl);
    case 'amplimed':
      return amplimedAdapter(config.amplimedBaseUrl, undefined, o.amplimedIdentifier?.trim() || undefined);
    case 'all4clinic':
      return all4clinicAdapter(config.all4clinicBaseUrl);
    case 'asasaude':
      return asasaudeAdapter(config.asasaudeBaseUrl, undefined, { lookbackDays: config.asasaudeLookbackDays, lookaheadDays: config.asasaudeLookaheadDays });
  }
}

export const PRONTUARIO_IDS: readonly ProntuarioId[] = ['feegow', 'amplimed', 'all4clinic', 'asasaude'];

export const isProntuarioId = (v: unknown): v is ProntuarioId => typeof v === 'string' && (PRONTUARIO_IDS as readonly string[]).includes(v);
