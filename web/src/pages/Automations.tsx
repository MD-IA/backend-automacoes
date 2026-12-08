import { CalendarClock, Plug, Webhook, Workflow } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useActions, useAutomations } from '../api/queries';
import type { AutomationInfo } from '../api/types';
import { StatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { Card, EmptyState, ErrorBox, PageHeader, Skeleton, Toggle } from '../components/ui';
import { describeCron, relativeTime } from '../lib/format';
import { useTitle } from '../lib/hooks';

function Chip({ icon: Icon, children }: { icon: typeof Plug; children: React.ReactNode }) {
  return <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted"><Icon size={12} />{children}</span>;
}

function AutomationCard({ a }: { a: AutomationInfo }) {
  const { enableAutomation } = useActions();
  const toast = useToast();
  return (
    <Card className="flex flex-col">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"><Workflow size={19} /></div>
          <div className="min-w-0">
            <h2 className="truncate font-semibold"><Link to={`/automacoes/${a.id}`} className="hover:underline">{a.name}</Link></h2>
            <p className="font-mono text-xs text-muted">{a.id} · v{a.version}</p>
          </div>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-xs text-muted">
          <Toggle checked={a.enabled} label={a.enabled ? 'Desligar' : 'Ligar'} onChange={(v) => enableAutomation.mutate({ id: a.id, enabled: v }, { onSuccess: () => toast.ok(v ? 'Automação ligada.' : 'Automação desligada.'), onError: (e) => toast.error(e.message) })} />
          {a.enabled ? 'Ligada' : 'Desligada'}
        </label>
      </div>
      <p className="mt-3 text-sm text-muted">{a.description ?? 'Sem descrição.'}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Chip icon={Webhook}>Recebe webhooks</Chip>
        {a.triggers.schedule && <Chip icon={CalendarClock}>{a.scheduleCron ? describeCron(a.scheduleCron) : 'Agendamento disponível'}</Chip>}
        {Object.entries(a.connections).map(([role, c]) => <Chip key={role} icon={Plug}>{role}: {c.systems.length > 2 ? `${c.systems.length} sistemas` : c.systems.join(' | ')}</Chip>)}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t pt-4">
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted">
          {a.lastRun ? <><StatusBadge status={a.lastRun.status} /><span>última execução {relativeTime(a.lastRun.createdAt)}</span></> : <span>Ainda não rodou</span>}
          {a.nextRunAt && <span>· próxima {relativeTime(a.nextRunAt)}</span>}
        </div>
        <div className="flex gap-1.5">
          <Link to={`/execucoes?automation=${a.id}`} className="inline-flex h-8 items-center rounded-lg px-2.5 text-[13px] font-medium text-muted hover:bg-surface-2 hover:text-fg">Execuções</Link>
          <Link to={`/automacoes/${a.id}`} className="inline-flex h-8 items-center rounded-lg bg-accent px-2.5 text-[13px] font-medium text-accent-fg hover:opacity-90">Webhook e configuração</Link>
        </div>
      </div>
    </Card>
  );
}

export function Automations() {
  useTitle('Automações');
  const { data, error, isLoading, refetch } = useAutomations();
  return (
    <>
      <PageHeader title="Automações" subtitle="Cada automação tem o seu webhook de entrada: um sistema externo envia os dados para a URL dela e a automação processa. Abra uma para ver a URL e ajustar a configuração." />
      {error ? <ErrorBox error={error} onRetry={() => refetch()} /> : isLoading ? <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-52" />)}</div> : !data?.items.length ? <Card><EmptyState icon={<Workflow size={20} />} title="Nenhuma automação instalada" /></Card> : (
        <div className="grid gap-4 lg:grid-cols-2">{data.items.map((a) => <AutomationCard key={a.id} a={a} />)}</div>
      )}
    </>
  );
}
