import { ArrowLeft, KeyRound, Pencil, Play, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useActions, useCan, useConnections, useInbox, useInstance, useRuns } from '../api/queries';
import { InstanceFormModal } from '../components/InstanceForm';
import { JsonView } from '../components/JsonView';
import { RunTable } from '../components/RunTable';
import { InboxBadge } from '../components/StatusBadge';
import { RunNowModal } from '../components/RunNowModal';
import { useToast } from '../components/Toast';
import { Button, Card, ConfirmDialog, CopyButton, ErrorBox, KeyValue, Mono, SectionTitle, Skeleton, Toggle } from '../components/ui';
import { describeCron, formatDateTime, relativeTime } from '../lib/format';
import { useTitle } from '../lib/hooks';

export function InstanceDetail() {
  const { id = '' } = useParams();
  const inst = useInstance(id);
  const runs = useRuns({ instance: id, limit: 10, offset: 0, hideIgnored: false });
  const connections = useConnections();
  const inbox = useInbox({ instance: id, limit: 5, offset: 0 });
  const { enableInstance, deleteInstance, rotateToken } = useActions();
  const can = useCan();
  const toast = useToast();
  const nav = useNavigate();
  const [edit, setEdit] = useState(false);
  const [run, setRun] = useState(false);
  const [del, setDel] = useState(false);
  const [rot, setRot] = useState(false);
  const i = inst.data;
  useTitle(i ? i.name : 'Instância');

  if (inst.error) return <ErrorBox error={inst.error} onRetry={() => inst.refetch()} />;
  if (!i) return <div className="space-y-4"><Skeleton className="h-8 w-64" /><Skeleton className="h-48" /></div>;
  const url = i.webhookPath ? `${location.origin}${i.webhookPath}` : null;

  return (
    <>
      <Link to="/instancias" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg"><ArrowLeft size={15} /> Instâncias</Link>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{i.name}</h1>
          <p className="mt-0.5 text-sm text-muted">{i.automationName}{i.scope ? ` · ${i.scope}` : ''} · <Mono>{i.id}</Mono></p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="mr-1 flex items-center gap-2 text-sm"><Toggle checked={i.enabled} disabled={!can.operate} label={i.enabled ? 'Desligar' : 'Ligar'} onChange={(v) => enableInstance.mutate({ id: i.id, enabled: v }, { onSuccess: () => toast.ok(v ? 'Instância ligada.' : 'Instância desligada.'), onError: (e) => toast.error(e.message) })} />{i.enabled ? 'Ligada' : 'Desligada'}</label>
          {can.operate && <Button variant="primary" icon={<Play size={15} />} onClick={() => setRun(true)}>Executar agora</Button>}
          {can.admin && <Button icon={<Pencil size={15} />} onClick={() => setEdit(true)}>Editar</Button>}
          {can.admin && <Button variant="ghost" icon={<Trash2 size={15} />} onClick={() => setDel(true)} aria-label="Excluir instância" />}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <SectionTitle>Resumo</SectionTitle>
          <KeyValue items={[
            ['Automação', <Link key="a" to="/automacoes" className="text-accent hover:underline">{i.automationName}</Link>],
            ['Agendamento', i.scheduleCron ? <span key="s">{describeCron(i.scheduleCron)} <span className="text-muted">({i.scheduleTz})</span><br /><Mono className="text-muted">{i.scheduleCron}</Mono>{i.enabled && i.nextRunAt ? <span className="block text-xs text-muted">próxima {relativeTime(i.nextRunAt)} · {formatDateTime(i.nextRunAt)}</span> : null}</span> : 'Sem agendamento'],
            ['Conexões', Object.keys(i.connections).length ? <ul key="c" className="space-y-0.5">{Object.entries(i.connections).map(([role, cid]) => <li key={role}><span className="text-muted">{role}:</span> {connections.data?.items.find((c) => c.id === cid)?.name ?? <Mono>{cid}</Mono>}</li>)}</ul> : <span className="text-muted">nenhuma (as credenciais vêm na entrada)</span>],
            ['Criada em', formatDateTime(i.createdAt)],
          ]} />
          {Object.keys(i.config).length > 0 && <div className="mt-4"><p className="mb-1.5 text-xs font-medium text-muted">Configuração</p><JsonView value={i.config} collapsed maxHeight={220} /></div>}
        </Card>

        {url ? (
          <Card>
            <SectionTitle>Webhook de entrada</SectionTitle>
            <p className="text-sm text-muted">Cadastre esta URL no sistema que vai enviar os eventos (método <Mono>POST</Mono>, corpo JSON). Cada chamada é gravada e processada em segundo plano.</p>
            <div className="mt-3 flex items-center gap-2 rounded-lg border bg-surface-2 p-2"><Mono className="min-w-0 flex-1 break-all">{url}</Mono><CopyButton text={url} /></div>
            <p className="mt-2 text-xs text-[var(--st-partial-fg)]">O final da URL é a senha deste webhook. Não compartilhe. {!i.enabled && 'Instância desligada: os eventos chegam, mas são ignorados.'}</p>
            {i.webhookToken && (
              <details className="mt-2 text-xs text-muted">
                <summary className="cursor-pointer">Preferível, se o remetente aceitar header: token fora da URL</summary>
                <p className="mt-1.5">URL: <Mono>{`${location.origin}/hooks/${i.id}`}</Mono> com o header <Mono>x-webhook-token</Mono> = <Mono className="break-all">{i.webhookToken}</Mono>. Assim o token não aparece em logs de proxy.</p>
              </details>
            )}
            {can.admin && <Button className="mt-3" size="sm" icon={<KeyRound size={14} />} onClick={() => setRot(true)}>Gerar novo token</Button>}
          </Card>
        ) : i.inbound ? (
          <Card><SectionTitle>Webhook de entrada</SectionTitle><p className="text-sm text-muted">Esta instância recebe webhooks. A URL (que contém o token de acesso) só é exibida para administradores.</p></Card>
        ) : (
          <Card><SectionTitle>Gatilhos</SectionTitle><p className="text-sm text-muted">{i.scheduleCron ? 'Roda pelo agendamento ao lado' : 'Esta instância não tem agendamento'}; também pode ser executada manualmente ou, se a automação aceitar, por webhook do Painel.</p></Card>
        )}
      </div>

      <Card pad={false} className="mt-4">
        <div className="flex items-center justify-between px-4 pt-4 sm:px-5"><SectionTitle>Execuções recentes</SectionTitle><Link to={`/execucoes?instance=${i.id}`} className="mb-3 text-xs font-medium text-accent hover:underline">Ver todas</Link></div>
        {runs.data?.items.length ? <RunTable runs={runs.data.items} showAutomation={false} /> : <p className="px-5 pb-5 text-sm text-muted">Ainda não rodou.</p>}
      </Card>

      {i.inbound && inbox.data && inbox.data.items.length > 0 && (
        <Card className="mt-4">
          <div className="flex items-center justify-between"><SectionTitle>Webhooks recebidos</SectionTitle><Link to={`/entrada?instance=${i.id}`} className="mb-3 text-xs font-medium text-accent hover:underline">Ver todos</Link></div>
          <ul className="divide-y text-sm">{inbox.data.items.map((r) => <li key={r.id} className="flex items-center justify-between gap-3 py-2"><span className="text-muted">{relativeTime(r.receivedAt)}</span><span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{r.payloadPreview}</span><InboxBadge s={r.status} /></li>)}</ul>
        </Card>
      )}

      <InstanceFormModal open={edit} onClose={() => setEdit(false)} instance={i} />
      {run && <RunNowModal open onClose={() => setRun(false)} instance={i} />}
      <ConfirmDialog open={del} danger title="Excluir esta instância?" confirmLabel="Excluir" loading={deleteInstance.isPending} onClose={() => setDel(false)} onConfirm={() => deleteInstance.mutate(i.id, { onSuccess: () => { toast.ok('Instância excluída.'); nav('/instancias'); }, onError: (e) => toast.error(e.message) })}>O agendamento e o webhook de entrada deixam de funcionar. O histórico de execuções continua até expirar (30 dias).</ConfirmDialog>
      <ConfirmDialog open={rot} title="Gerar novo token?" confirmLabel="Gerar novo token" loading={rotateToken.isPending} onClose={() => setRot(false)} onConfirm={() => rotateToken.mutate(i.id, { onSuccess: () => { toast.ok('Novo token gerado. Atualize a URL no sistema que envia os eventos.'); setRot(false); }, onError: (e) => toast.error(e.message) })}>A URL atual para de funcionar imediatamente. Você precisará cadastrar a nova URL no sistema que envia os eventos.</ConfirmDialog>
    </>
  );
}
