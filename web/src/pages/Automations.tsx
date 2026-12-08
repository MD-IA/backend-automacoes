import { Boxes, CalendarClock, Download, Plug, Plus, Workflow, Webhook } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAutomations, useCan } from '../api/queries';
import { InstanceFormModal } from '../components/InstanceForm';
import { StatusBadge } from '../components/StatusBadge';
import { Button, Card, EmptyState, ErrorBox, PageHeader, Skeleton } from '../components/ui';
import { relativeTime } from '../lib/format';
import { useTitle } from '../lib/hooks';

function Chip({ icon: Icon, children }: { icon: typeof Plug; children: React.ReactNode }) {
  return <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted"><Icon size={12} />{children}</span>;
}

export function Automations() {
  useTitle('Automações');
  const { data, error, isLoading, refetch } = useAutomations();
  const [create, setCreate] = useState<string | null>(null);
  const can = useCan();
  const nav = useNavigate();
  return (
    <>
      <PageHeader title="Automações" subtitle="O que a plataforma sabe fazer. Cada automação é ligada a uma clínica por meio de uma instância." />
      {error ? <ErrorBox error={error} onRetry={() => refetch()} /> : isLoading ? <div className="grid gap-4 md:grid-cols-2">{[0, 1].map((i) => <Skeleton key={i} className="h-52" />)}</div> : !data?.items.length ? <Card><EmptyState icon={<Workflow size={20} />} title="Nenhuma automação instalada" /></Card> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {data.items.map((a) => (
            <Card key={a.id} className="flex flex-col">
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"><Workflow size={19} /></div>
                  <div className="min-w-0"><h2 className="truncate font-semibold">{a.name}</h2><p className="font-mono text-xs text-muted">{a.id} · v{a.version}</p></div>
                </div>
                {a.lastRun && <StatusBadge status={a.lastRun.status} />}
              </div>
              <p className="mt-3 text-sm text-muted">{a.description ?? 'Sem descrição.'}</p>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {a.triggers.schedule && <Chip icon={CalendarClock}>Agendamento</Chip>}
                {a.triggers.inbound && <Chip icon={Download}>Recebe webhooks</Chip>}
                {a.triggers.webhooks.length > 0 && <Chip icon={Webhook}>{a.triggers.webhooks.length} webhook{a.triggers.webhooks.length > 1 ? 's' : ''} do Painel</Chip>}
                {Object.entries(a.connections).map(([role, c]) => <Chip key={role} icon={Plug}>{role}: {c.systems.length > 2 ? `${c.systems.length} sistemas` : c.systems.join(' | ')}</Chip>)}
              </div>
              <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t pt-4 mt-4">
                <p className="text-xs text-muted">{a.instances} {a.instances === 1 ? 'instância' : 'instâncias'}{a.lastRun ? ` · última execução ${relativeTime(a.lastRun.createdAt)}` : ''}</p>
                <div className="flex gap-1.5">
                  <Link to={`/execucoes?automation=${a.id}`} className="inline-flex h-8 items-center rounded-lg px-2.5 text-[13px] font-medium text-muted hover:bg-surface-2 hover:text-fg">Execuções</Link>
                  <Link to={`/instancias?automacao=${a.id}`} className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-muted hover:bg-surface-2 hover:text-fg"><Boxes size={14} />Instâncias</Link>
                  {can.admin && <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setCreate(a.id)}>Nova instância</Button>}
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      <InstanceFormModal open={create !== null} onClose={() => setCreate(null)} automationId={create ?? undefined} onSaved={(i) => nav(`/instancias/${i.id}`)} />
    </>
  );
}
