import { Boxes, Play, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useActions, useCan, useAutomations, useInstances } from '../api/queries';
import type { InstanceView } from '../api/types';
import { InstanceFormModal } from '../components/InstanceForm';
import { RunNowModal } from '../components/RunNowModal';
import { StatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { Button, Card, EmptyState, ErrorBox, PageHeader, Select, Skeleton, Toggle } from '../components/ui';
import { describeCron, relativeTime } from '../lib/format';
import { useTitle, useUrlState } from '../lib/hooks';

export function Instances() {
  useTitle('Instâncias');
  const [f, set] = useUrlState({ automacao: '' });
  const automations = useAutomations();
  const { data, error, isLoading, refetch } = useInstances(f.automacao || undefined);
  const { enableInstance } = useActions();
  const can = useCan();
  const toast = useToast();
  const nav = useNavigate();
  const [create, setCreate] = useState(false);
  const [runFor, setRunFor] = useState<InstanceView | null>(null);

  return (
    <>
      <PageHeader title="Instâncias" subtitle="Cada instância liga uma automação a uma clínica: quem, quando e com quais credenciais." actions={can.admin ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setCreate(true)}>Nova instância</Button> : undefined} />
      <div className="mb-4 max-w-xs">
        <Select value={f.automacao} onChange={(e) => set({ automacao: e.target.value })} aria-label="Automação">
          <option value="">Todas as automações</option>
          {automations.data?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </Select>
      </div>
      <Card pad={false}>
        {error ? <div className="p-4"><ErrorBox error={error} onRetry={() => refetch()} /></div> : isLoading ? <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12" />)}</div> : !data?.items.length ? (
          <EmptyState icon={<Boxes size={20} />} title="Nenhuma instância" action={can.admin ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setCreate(true)}>Criar a primeira</Button> : undefined}>Crie uma instância para uma clínica rodar uma automação.</EmptyState>
        ) : (
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2.5 font-medium">Ligada</th><th className="px-3 py-2.5 font-medium">Instância</th><th className="hidden px-3 py-2.5 font-medium md:table-cell">Agendamento</th><th className="px-3 py-2.5 font-medium">Última execução</th><th className="px-3 py-2.5" /></tr></thead>
              <tbody>
                {data.items.map((i) => (
                  <tr key={i.id} className="relative border-b last:border-0 hover:bg-hover">
                    <td className="px-4 py-3"><span className="relative z-10"><Toggle checked={i.enabled} disabled={!can.operate} label={i.enabled ? 'Desligar' : 'Ligar'} onChange={(v) => enableInstance.mutate({ id: i.id, enabled: v }, { onSuccess: () => toast.ok(v ? 'Instância ligada.' : 'Instância desligada.'), onError: (e) => toast.error(e.message) })} /></span></td>
                    <td className="px-3 py-3">
                      <Link to={`/instancias/${i.id}`} className="font-medium after:absolute after:inset-0 hover:text-accent">{i.name}</Link>
                      <p className="text-xs text-muted">{i.automationName}{i.scope ? ` · ${i.scope}` : ''}</p>
                    </td>
                    <td className="hidden px-3 py-3 md:table-cell">
                      {i.scheduleCron ? <><p>{describeCron(i.scheduleCron)}</p><p className="text-xs text-muted">{i.enabled && i.nextRunAt ? `próxima ${relativeTime(i.nextRunAt)}` : i.enabled ? '' : 'pausado'}</p></> : <span className="text-muted">{i.inbound ? 'Recebe webhooks' : '—'}</span>}
                    </td>
                    <td className="px-3 py-3">{i.lastRun ? <div className="flex flex-col items-start gap-0.5"><StatusBadge status={i.lastRun.status} /><span className="text-xs text-muted">{relativeTime(i.lastRun.createdAt)}</span></div> : <span className="text-muted">—</span>}</td>
                    <td className="px-3 py-3 text-right"><span className="relative z-10">{can.operate && <Button size="sm" icon={<Play size={13} />} onClick={() => setRunFor(i)}>Executar</Button>}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <InstanceFormModal open={create} onClose={() => setCreate(false)} automationId={f.automacao || undefined} onSaved={(i) => nav(`/instancias/${i.id}`)} />
      {runFor && <RunNowModal open onClose={() => setRunFor(null)} instance={runFor} />}
    </>
  );
}
