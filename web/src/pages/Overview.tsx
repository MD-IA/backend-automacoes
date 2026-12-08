import { Activity, AlertTriangle, CheckCircle2, Clock, Inbox as InboxIcon, Loader2, Workflow } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useOverview } from '../api/queries';
import type { Overview as OverviewData, RunStatus } from '../api/types';
import { ProgressBar, RunList } from '../components/RunTable';
import { RunsChart } from '../components/RunsChart';
import { StatusBadge } from '../components/StatusBadge';
import { Card, EmptyState, ErrorBox, PageHeader, SectionTitle, Skeleton } from '../components/ui';
import { cn } from '../lib/cn';
import { formatNumber, formatPercent, relativeTime } from '../lib/format';

const sum = (c: Partial<Record<RunStatus, number>>, ...keys: RunStatus[]) => keys.reduce((a, k) => a + (c[k] ?? 0), 0);

function Kpi({ icon: Icon, label, value, sub, tone }: { icon: typeof Activity; label: string; value: string; sub?: string; tone?: 'danger' | 'ok' }) {
  return (
    <Card className="flex items-start gap-3">
      <div className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', tone === 'danger' ? 'bg-[var(--st-failed-bg)] text-[var(--st-failed-fg)]' : tone === 'ok' ? 'bg-[var(--st-ok-bg)] text-[var(--st-ok-fg)]' : 'bg-accent-soft text-accent')}>
        <Icon size={18} />
      </div>
      <div className="min-w-0">
        <p className="text-[13px] text-muted">{label}</p>
        <p className="text-[26px] leading-tight font-semibold tracking-tight">{value}</p>
        {sub && <p className="mt-0.5 text-xs text-muted">{sub}</p>}
      </div>
    </Card>
  );
}

export function Overview() {
  const { data, error, refetch, isLoading } = useOverview();
  if (error) return <ErrorBox error={error} onRetry={() => refetch()} />;
  if (isLoading || !data) return <OverviewSkeleton />;
  const d: OverviewData = data;
  const t24 = d.totals['24h'];
  const t7 = d.totals['7d'];
  const decided24 = sum(t24, 'ok', 'partial', 'failed');
  const decided7 = sum(t7, 'ok', 'partial', 'failed');
  const rate7 = decided7 ? (t7.ok ?? 0) / decided7 : null;
  const failed24 = sum(t24, 'failed', 'partial', 'interrupted');
  const running = d.running.length;
  const inboxTotal = Object.values(d.inbox).reduce((a, b) => a + b, 0);

  return (
    <>
      <PageHeader title="Painel" subtitle="Como estão as automações agora e nos últimos 30 dias." />

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi icon={Activity} label="Execuções em 24 h" value={formatNumber(decided24)} sub={`${formatNumber(decided7)} em 7 dias`} />
        <Kpi icon={CheckCircle2} label="Taxa de sucesso (7 dias)" value={formatPercent(rate7)} sub={decided7 ? `${formatNumber(t7.ok ?? 0)} de ${formatNumber(decided7)}` : 'Sem execuções'} tone={rate7 !== null && rate7 >= 0.95 ? 'ok' : undefined} />
        <Kpi icon={AlertTriangle} label="Com problema em 24 h" value={formatNumber(failed24)} sub={failed24 ? 'Falhas, parciais e interrompidas' : 'Nada a investigar'} tone={failed24 ? 'danger' : 'ok'} />
        <Kpi icon={Loader2} label="Em andamento agora" value={formatNumber(running)} sub={running ? 'Atualiza sozinho' : 'Nenhuma rodando'} />
      </div>

      <Card className="mt-4">
        <SectionTitle>Execuções por dia · últimos 30 dias</SectionTitle>
        <RunsChart daily={d.daily} />
      </Card>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card pad={false}>
          <div className="px-4 pt-4 sm:px-5"><SectionTitle right={<Link to="/execucoes?status=failed,partial,interrupted" className="text-xs font-medium text-accent hover:underline">Ver todas</Link>}>Precisa de atenção · 24 h</SectionTitle></div>
          {d.attention.length ? <RunList runs={d.attention} /> : <EmptyState icon={<CheckCircle2 size={20} />} title="Tudo certo">Nenhuma falha nas últimas 24 horas.</EmptyState>}
        </Card>
        <Card pad={false}>
          <div className="px-4 pt-4 sm:px-5"><SectionTitle>Em andamento</SectionTitle></div>
          {d.running.length ? (
            <ul className="divide-y">
              {d.running.map((r) => (
                <li key={r.id}>
                  <Link to={`/execucoes/${r.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3 hover:bg-hover sm:px-5">
                    <StatusBadge status={r.status} />
                    <span className="min-w-0 flex-1 truncate font-medium">{r.automationName}<span className="ml-2 font-normal text-muted">{r.scope ?? r.instanceName ?? ''}</span></span>
                    <span className="text-xs text-muted">iniciada {relativeTime(r.startedAt ?? r.createdAt)}</span>
                    {r.progress && <ProgressBar done={r.progress.done} total={r.progress.total} className="w-full sm:w-44" />}
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<Clock size={20} />} title="Nada rodando agora">Quando uma sincronização longa estiver em andamento, o progresso aparece aqui.</EmptyState>
          )}
        </Card>
      </div>

      <div className="mt-6">
        <SectionTitle right={inboxTotal ? <Link to="/entrada" className="flex items-center gap-1 text-xs font-medium text-accent hover:underline"><InboxIcon size={13} />{inboxTotal} webhooks em 24 h · {d.inbox.failed ?? 0} com falha · {d.inbox.ignored ?? 0} ignorados</Link> : undefined}>Automações</SectionTitle>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {d.automations.map((a) => (
            <Link key={a.id} to={`/execucoes?automation=${a.id}`} className="group rounded-xl border bg-surface p-4 shadow-[var(--shadow)] transition-colors hover:border-border-strong">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-muted"><Workflow size={16} /></div>
                  <p className="line-clamp-2 font-medium leading-snug">{a.name}</p>
                </div>
                {a.lastRun ? <StatusBadge status={a.lastRun.status} /> : <span className="text-xs text-faint">sem execuções</span>}
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
                <div><dt className="text-muted">Sucesso 7 d</dt><dd className="mt-0.5 text-sm font-medium">{formatPercent(a.successRate7d)}</dd></div>
                <div><dt className="text-muted">Instâncias</dt><dd className="mt-0.5 text-sm font-medium">{a.instances.enabled}<span className="font-normal text-muted"> / {a.instances.total}</span></dd></div>
                <div><dt className="text-muted">Próxima</dt><dd className="mt-0.5 text-sm font-medium">{a.nextRunAt ? relativeTime(a.nextRunAt) : '—'}</dd></div>
              </dl>
              {a.lastRun && <p className="mt-2.5 truncate border-t pt-2 text-xs text-muted">Última: {relativeTime(a.lastRun.createdAt)}{a.lastRun.scope ? ` · ${a.lastRun.scope}` : ''}</p>}
            </Link>
          ))}
        </div>
      </div>
    </>
  );
}

function OverviewSkeleton() {
  return (
    <div>
      <Skeleton className="mb-5 h-8 w-40" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[92px]" />)}</div>
      <Skeleton className="mt-4 h-72" />
    </div>
  );
}
