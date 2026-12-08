import { Link } from 'react-router-dom';
import type { RunSummary } from '../api/types';
import { cn } from '../lib/cn';
import { formatDuration, formatShort, relativeTime, TRIGGER_LABEL } from '../lib/format';
import { StatusBadge } from './StatusBadge';

export function ProgressBar({ done, total, className }: { done: number; total?: number; className?: string }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null;
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
        <div className={cn('h-full rounded-full bg-[var(--st-running-dot)] transition-all', pct === null && 'pulse-dot w-1/3')} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      <span className="text-xs whitespace-nowrap text-muted tabular">{total ? `${done}/${total}` : done}</span>
    </div>
  );
}

export function ItemsSummary({ r }: { r: Pick<RunSummary, 'itemsOk' | 'itemsFailed' | 'itemsSkipped'> }) {
  if (!r.itemsOk && !r.itemsFailed && !r.itemsSkipped) return <span className="text-faint">—</span>;
  return (
    <span className="inline-flex items-center gap-2.5 text-[13px] tabular">
      <span title="Sucesso" className="text-[var(--st-ok-fg)]">✔ {r.itemsOk}</span>
      {r.itemsFailed > 0 && <span title="Falhas" className="font-medium text-[var(--st-failed-fg)]">✖ {r.itemsFailed}</span>}
      {r.itemsSkipped > 0 && <span title="Descartados" className="text-muted">↷ {r.itemsSkipped}</span>}
    </span>
  );
}

/** Tabela de execuções (usada no Painel e na lista). `compact` esconde colunas secundárias. */
export function RunTable({ runs, compact, showAutomation = true }: { runs: RunSummary[]; compact?: boolean; showAutomation?: boolean }) {
  return (
    <div className="scroll-thin overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted">
            <th className="px-4 py-2.5 font-medium">Status</th>
            {showAutomation && <th className="px-3 py-2.5 font-medium">Automação</th>}
            <th className="px-3 py-2.5 font-medium">Escopo</th>
            {!compact && <th className="hidden px-3 py-2.5 font-medium md:table-cell">Gatilho</th>}
            <th className="px-3 py-2.5 font-medium">Início</th>
            {!compact && <th className="hidden px-3 py-2.5 text-right font-medium sm:table-cell">Duração</th>}
            <th className="px-3 py-2.5 font-medium">Itens</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id} className="group relative border-b last:border-0 hover:bg-hover">
              <td className="px-4 py-2.5 whitespace-nowrap">
                <Link to={`/execucoes/${r.id}`} className="inline-block after:absolute after:inset-0 focus-visible:outline-offset-0" aria-label={`Abrir execução de ${r.automationName}`}>
                  <StatusBadge status={r.status} />
                </Link>
              </td>
              {showAutomation && <td className="max-w-[220px] truncate px-3 py-2.5 font-medium" title={r.automationName}>{r.automationName}</td>}
              <td className="max-w-[200px] truncate px-3 py-2.5 text-muted" title={r.instanceName ?? r.scope ?? ''}>{r.scope ?? r.instanceName ?? '—'}</td>
              {!compact && <td className="hidden px-3 py-2.5 text-muted md:table-cell">{TRIGGER_LABEL[r.trigger] ?? r.trigger}</td>}
              <td className="px-3 py-2.5 whitespace-nowrap text-muted" title={formatShort(r.createdAt)}>{relativeTime(r.createdAt)}</td>
              {!compact && <td className="hidden px-3 py-2.5 text-right whitespace-nowrap text-muted tabular sm:table-cell">{formatDuration(r.durationMs)}</td>}
              <td className="px-3 py-2.5 whitespace-nowrap">
                {r.status === 'running' && r.progress ? <ProgressBar done={r.progress.done} total={r.progress.total} className="w-36" /> : <ItemsSummary r={r} />}
                {r.error && r.status !== 'running' && <p className="mt-0.5 max-w-[320px] truncate text-xs text-[var(--st-failed-fg)]" title={r.error}>{r.error}</p>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Lista compacta (cabe em cartões estreitos): status, nome, escopo/erro e quando. */
export function RunList({ runs }: { runs: RunSummary[] }) {
  return (
    <ul className="divide-y">
      {runs.map((r) => (
        <li key={r.id}>
          <Link to={`/execucoes/${r.id}`} className="flex items-start gap-3 px-4 py-3 hover:bg-hover sm:px-5">
            <span className="pt-0.5"><StatusBadge status={r.status} /></span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{r.automationName}</span>
              <span className="block truncate text-xs text-muted">{r.scope ?? r.instanceName ?? '—'}{r.error ? ` · ${r.error}` : ''}</span>
            </span>
            <span className="shrink-0 text-right text-xs text-muted">
              <span className="block">{relativeTime(r.createdAt)}</span>
              <span className="mt-0.5 block"><ItemsSummary r={r} /></span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
