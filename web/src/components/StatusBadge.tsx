import type { EventLevel, InboxRow, ItemStatus, RunStatus } from '../api/types';
import { cn } from '../lib/cn';

type Tone = 'ok' | 'partial' | 'failed' | 'running' | 'queued' | 'ignored' | 'cancelled' | 'interrupted';
const RUN_LABEL: Record<RunStatus, string> = { ok: 'Sucesso', partial: 'Parcial', failed: 'Falhou', running: 'Em andamento', queued: 'Na fila', ignored: 'Ignorada', cancelled: 'Cancelada', interrupted: 'Interrompida' };
const ITEM_TONE: Record<ItemStatus, Tone> = { ok: 'ok', failed: 'failed', skipped: 'ignored' };
const ITEM_LABEL: Record<ItemStatus, string> = { ok: 'OK', failed: 'Falhou', skipped: 'Descartado' };
const LEVEL_TONE: Record<EventLevel, Tone> = { debug: 'ignored', info: 'running', warn: 'partial', error: 'failed' };
const LEVEL_LABEL: Record<EventLevel, string> = { debug: 'debug', info: 'info', warn: 'aviso', error: 'erro' };

function Pill({ tone, children, pulse, className }: { tone: Tone; children: React.ReactNode; pulse?: boolean; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap', className)} style={{ background: `var(--st-${tone}-bg)`, color: `var(--st-${tone}-fg)` }}>
      <span className={cn('h-1.5 w-1.5 rounded-full', pulse && 'pulse-dot')} style={{ background: `var(--st-${tone}-dot)` }} />
      {children}
    </span>
  );
}

export const StatusBadge = ({ status }: { status: RunStatus }) => (
  <Pill tone={status} pulse={status === 'running'}>
    {RUN_LABEL[status]}
  </Pill>
);
export const ItemBadge = ({ status }: { status: ItemStatus }) => <Pill tone={ITEM_TONE[status]}>{ITEM_LABEL[status]}</Pill>;
export const LevelBadge = ({ level }: { level: EventLevel }) => <Pill tone={LEVEL_TONE[level]}>{LEVEL_LABEL[level]}</Pill>;
export const statusLabel = (s: RunStatus) => RUN_LABEL[s];
export const statusColor = (s: RunStatus) => `var(--st-${s}-dot)`;
export const toneOf = (s: string) => `var(--st-${s}-dot)`;

export const INBOX_STATUS: Record<InboxRow['status'], { label: string; tone: Tone }> = {
  pending: { label: 'Na fila', tone: 'queued' },
  processing: { label: 'Processando', tone: 'running' },
  done: { label: 'Processado', tone: 'ok' },
  ignored: { label: 'Ignorado', tone: 'ignored' },
  failed: { label: 'Falhou', tone: 'failed' },
};
export const InboxBadge = ({ s }: { s: InboxRow['status'] }) => (
  <Pill tone={INBOX_STATUS[s].tone} pulse={s === 'processing'}>
    {INBOX_STATUS[s].label}
  </Pill>
);
