import { Inbox as InboxIcon } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAutomations, useInbox, useInboxRow } from '../api/queries';
import { INBOX_STATUS, InboxBadge } from '../components/StatusBadge';
import { JsonView } from '../components/JsonView';
import { Card, EmptyState, ErrorBox, KeyValue, Modal, Mono, PageHeader, Pagination, Select, Skeleton, Spinner } from '../components/ui';
import { formatDateTime, relativeTime } from '../lib/format';
import { cn } from '../lib/cn';
import { useTitle, useUrlState } from '../lib/hooks';

const PAGE = 30;
export function InboxPage() {
  useTitle('Webhooks recebidos');
  const [f, set] = useUrlState({ automation: '', status: '', pagina: '0' });
  const automations = useAutomations();
  const list = useInbox({ automation: f.automation || undefined, status: f.status || undefined, limit: PAGE, offset: Number(f.pagina) * PAGE });
  const [openId, setOpenId] = useState<number | null>(null);
  return (
    <>
      <PageHeader title="Webhooks recebidos" subtitle="Mensagens e eventos que sistemas externos (como o CRM) enviaram. Cada um é gravado antes de ser processado, então nada se perde se o servidor reiniciar." />
      <Card className="mb-4"><div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        <Select value={f.automation} onChange={(e) => set({ automation: e.target.value, pagina: '0' })} aria-label="Automação"><option value="">Todas as automações</option>{automations.data?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
        <Select value={f.status} onChange={(e) => set({ status: e.target.value, pagina: '0' })} aria-label="Status"><option value="">Qualquer status</option>{Object.entries(INBOX_STATUS).map(([id, s]) => <option key={id} value={id}>{s.label}</option>)}</Select>
      </div></Card>
      <Card pad={false}>
        {list.error ? <div className="p-4"><ErrorBox error={list.error} onRetry={() => list.refetch()} /></div> : list.isLoading ? <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-10" />)}</div> : list.data?.items.length ? (
          <>
            <div className="scroll-thin overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2.5 font-medium">Status</th><th className="px-3 py-2.5 font-medium">Automação</th><th className="px-3 py-2.5 font-medium">Recebido</th><th className="hidden px-3 py-2.5 font-medium md:table-cell">Conteúdo</th><th className="px-3 py-2.5 font-medium">Motivo / execução</th></tr></thead>
                <tbody>
                  {list.data.items.map((r) => (
                    <tr key={r.id} onClick={() => setOpenId(r.id)} className="cursor-pointer border-b last:border-0 hover:bg-hover">
                      <td className="px-4 py-2.5"><InboxBadge s={r.status} />{r.attempts > 1 && <span className="ml-1.5 text-xs text-muted">{r.attempts}ª tentativa</span>}</td>
                      <td className="px-3 py-2.5 font-medium">{r.automationName}</td>
                      <td className="px-3 py-2.5 whitespace-nowrap text-muted" title={formatDateTime(r.receivedAt)}>{relativeTime(r.receivedAt)}</td>
                      <td className="hidden max-w-[320px] truncate px-3 py-2.5 font-mono text-xs text-muted md:table-cell">{r.payloadPreview}</td>
                      <td className="max-w-[300px] px-3 py-2.5 text-[13px]">
                        {r.reason && <span className={cn('block truncate', r.status === 'failed' ? 'text-[var(--st-failed-fg)]' : 'text-muted')} title={r.reason}>{r.reason}</span>}
                        {r.runId && <Link to={`/execucoes/${r.runId}`} onClick={(e) => e.stopPropagation()} className="text-xs text-accent hover:underline">ver execução</Link>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination total={list.data.total} limit={PAGE} offset={Number(f.pagina) * PAGE} onChange={(o) => set({ pagina: String(o / PAGE) })} />
          </>
        ) : <EmptyState icon={<InboxIcon size={20} />} title="Nenhum webhook recebido">Quando um sistema externo chamar a URL de entrada de uma automação, o registro aparece aqui.</EmptyState>}
      </Card>
      <InboxDetail id={openId} onClose={() => setOpenId(null)} />
    </>
  );
}

function InboxDetail({ id, onClose }: { id: number | null; onClose: () => void }) {
  const row = useInboxRow(id);
  const r = row.data;
  return (
    <Modal open={id !== null} onClose={onClose} title="Webhook recebido" wide>
      {row.isLoading || !r ? <Spinner /> : (
        <div className="space-y-4">
          <KeyValue items={[['Status', <InboxBadge key="s" s={r.status} />], ['Automação', r.automationName], ['Recebido', formatDateTime(r.receivedAt)], ['Tentativas', String(r.attempts)], ['Chave de idempotência', r.idempotencyKey ? <Mono key="k">{r.idempotencyKey}</Mono> : '—'], ['Motivo', r.reason ?? '—'], ['Execução', r.runId ? <Link key="r" to={`/execucoes/${r.runId}`} className="text-accent hover:underline">abrir</Link> : '—']]} />
          <div><p className="mb-1.5 text-xs font-medium text-muted">Conteúdo recebido</p><JsonView value={r.payload} maxHeight={360} /></div>
        </div>
      )}
    </Modal>
  );
}
