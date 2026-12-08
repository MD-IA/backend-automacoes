import { Activity, FilterX } from 'lucide-react';
import { useAutomations, useInstances, useRuns } from '../api/queries';
import type { RunStatus } from '../api/types';
import { RunTable } from '../components/RunTable';
import { Button, Card, EmptyState, ErrorBox, PageHeader, Pagination, Select, Skeleton } from '../components/ui';
import { cn } from '../lib/cn';
import { useTitle, useUrlState } from '../lib/hooks';

const PAGE = 25;
const STATUS_CHIPS: Array<{ id: RunStatus; label: string }> = [
  { id: 'ok', label: 'Sucesso' },
  { id: 'partial', label: 'Parcial' },
  { id: 'failed', label: 'Falhou' },
  { id: 'running', label: 'Em andamento' },
  { id: 'interrupted', label: 'Interrompida' },
  { id: 'cancelled', label: 'Cancelada' },
  { id: 'ignored', label: 'Ignorada' },
];
const PERIODS: Record<string, { label: string; ms: number }> = { '': { label: 'Todo o período', ms: 0 }, '24h': { label: 'Últimas 24 h', ms: 86_400_000 }, '7d': { label: 'Últimos 7 dias', ms: 7 * 86_400_000 }, '30d': { label: 'Últimos 30 dias', ms: 30 * 86_400_000 } };

export function Runs() {
  useTitle('Execuções');
  const [f, set] = useUrlState({ automation: '', instance: '', status: '', trigger: '', periodo: '', ignoradas: '', pagina: '0' });
  const automations = useAutomations();
  const instances = useInstances(f.automation || undefined);
  const statuses = f.status.split(',').filter(Boolean);
  const offset = Number(f.pagina) * PAGE;
  const showIgnored = f.ignoradas === '1' || statuses.includes('ignored');
  const since = PERIODS[f.periodo]?.ms ? Date.now() - PERIODS[f.periodo]!.ms : undefined;
  const runs = useRuns({ automation: f.automation || undefined, instance: f.instance || undefined, status: statuses.length ? statuses : undefined, trigger: f.trigger || undefined, hideIgnored: !showIgnored, since: since ? Math.floor(since / 60_000) * 60_000 : undefined, limit: PAGE, offset });
  const active = Object.entries(f).some(([k, v]) => v && k !== 'pagina');

  const toggleStatus = (s: string) => set({ status: (statuses.includes(s) ? statuses.filter((x) => x !== s) : [...statuses, s]).join(','), pagina: '0' });

  return (
    <>
      <PageHeader title="Execuções" subtitle="Tudo o que rodou nos últimos dias, com filtros que ficam na URL (dá para compartilhar o link)." />
      <Card className="mb-4 space-y-3">
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
          <Select value={f.automation} onChange={(e) => set({ automation: e.target.value, instance: '', pagina: '0' })} aria-label="Automação">
            <option value="">Todas as automações</option>
            {automations.data?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
          <Select value={f.instance} onChange={(e) => set({ instance: e.target.value, pagina: '0' })} aria-label="Instância">
            <option value="">Todas as instâncias</option>
            {instances.data?.items.map((i) => <option key={i.id} value={i.id}>{i.name}{f.automation ? '' : ` · ${i.automationName}`}</option>)}
          </Select>
          <Select value={f.trigger} onChange={(e) => set({ trigger: e.target.value, pagina: '0' })} aria-label="Gatilho">
            <option value="">Qualquer gatilho</option>
            <option value="schedule">Agendada</option>
            <option value="webhook">Webhook</option>
            <option value="inbox">Entrada (webhook recebido)</option>
            <option value="manual">Manual</option>
          </Select>
          <Select value={f.periodo} onChange={(e) => set({ periodo: e.target.value, pagina: '0' })} aria-label="Período">
            {Object.entries(PERIODS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_CHIPS.map((s) => {
            const on = statuses.includes(s.id);
            return (
              <button key={s.id} onClick={() => toggleStatus(s.id)} aria-pressed={on} className={cn('inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[13px] transition-colors', on ? 'border-accent bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-surface-2')}>
                <span className="h-2 w-2 rounded-full" style={{ background: `var(--st-${s.id}-dot)` }} />
                {s.label}
              </button>
            );
          })}
          <label className="ml-1 flex items-center gap-1.5 text-[13px] text-muted">
            <input type="checkbox" checked={showIgnored} disabled={statuses.includes('ignored')} onChange={(e) => set({ ignoradas: e.target.checked ? '1' : '', pagina: '0' })} className="accent-[var(--accent)]" />
            mostrar ignoradas
          </label>
          {active && (
            <Button size="sm" variant="ghost" className="ml-auto" icon={<FilterX size={14} />} onClick={() => set({ automation: '', instance: '', status: '', trigger: '', periodo: '', ignoradas: '', pagina: '0' })}>
              Limpar filtros
            </Button>
          )}
        </div>
      </Card>

      <Card pad={false} className={cn(runs.isFetching && !runs.isLoading && 'opacity-80 transition-opacity')}>
        {runs.error ? (
          <div className="p-4"><ErrorBox error={runs.error} onRetry={() => runs.refetch()} /></div>
        ) : runs.isLoading ? (
          <div className="space-y-2 p-4">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : runs.data && runs.data.items.length ? (
          <>
            <RunTable runs={runs.data.items} />
            <Pagination total={runs.data.total} limit={PAGE} offset={offset} onChange={(o) => set({ pagina: String(o / PAGE) })} />
          </>
        ) : (
          <EmptyState icon={<Activity size={20} />} title="Nenhuma execução com esses filtros">{active ? 'Tente remover algum filtro.' : 'Assim que uma automação rodar, ela aparece aqui.'}</EmptyState>
        )}
      </Card>
    </>
  );
}
