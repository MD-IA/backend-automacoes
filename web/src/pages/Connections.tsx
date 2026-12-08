import { AlertTriangle, Pencil, Plug, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useActions, useCan, useAutomations, useConnections } from '../api/queries';
import type { ConnectionView } from '../api/types';
import { useToast } from '../components/Toast';
import { Button, Card, ConfirmDialog, EmptyState, ErrorBox, Field, IconButton, Input, Modal, Mono, PageHeader, Skeleton, Textarea } from '../components/ui';
import { relativeTime } from '../lib/format';
import { useTitle } from '../lib/hooks';

export function Connections() {
  useTitle('Conexões');
  const { data, error, isLoading, refetch } = useConnections();
  const { deleteConnection } = useActions();
  const can = useCan();
  const toast = useToast();
  const [edit, setEdit] = useState<ConnectionView | 'new' | null>(null);
  const [del, setDel] = useState<ConnectionView | null>(null);
  const [delError, setDelError] = useState<string | null>(null);

  return (
    <>
      <PageHeader title="Conexões" subtitle="Credenciais dos sistemas externos (prontuários, CRM). Ficam criptografadas e os valores nunca são exibidos de volta." actions={can.admin ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEdit('new')}>Nova conexão</Button> : undefined} />
      {data && !data.keyConfigured && (
        <div className="mb-4 flex gap-2.5 rounded-xl border border-[var(--st-failed-dot)]/30 bg-[var(--st-failed-bg)] px-4 py-3 text-sm text-[var(--st-failed-fg)]">
          <AlertTriangle size={17} className="mt-0.5 shrink-0" />
          <p><strong>APP_SECRET_KEY não configurada.</strong> Sem ela não é possível guardar nem usar conexões. Defina no <Mono>.env</Mono> da VPS (rode <Mono>bash deploy/setup.sh</Mono> para gerar) e reinicie.</p>
        </div>
      )}
      <Card pad={false}>
        {error ? <div className="p-4"><ErrorBox error={error} onRetry={() => refetch()} /></div> : isLoading ? <div className="space-y-2 p-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12" />)}</div> : !data?.items.length ? (
          <EmptyState icon={<Plug size={20} />} title="Nenhuma conexão cadastrada" action={can.admin ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setEdit('new')}>Cadastrar a primeira</Button> : undefined}>Cadastre o token do prontuário e do CRM de cada clínica para as automações rodarem sozinhas.</EmptyState>
        ) : (
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2.5 font-medium">Nome</th><th className="px-3 py-2.5 font-medium">Sistema</th><th className="hidden px-3 py-2.5 font-medium md:table-cell">Segredos</th><th className="px-3 py-2.5 font-medium">Usada por</th><th className="hidden px-3 py-2.5 font-medium sm:table-cell">Atualizada</th><th className="px-3 py-2.5" /></tr></thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id} className="border-b last:border-0 hover:bg-hover">
                    <td className="px-4 py-3"><p className="font-medium">{c.name}</p><p className="font-mono text-xs text-muted">{c.id}</p></td>
                    <td className="px-3 py-3"><span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium">{c.system}</span></td>
                    <td className="hidden px-3 py-3 md:table-cell"><span className="text-xs text-muted">{c.secretKeys.map((k) => `${k} ••••••••`).join(' · ')}</span></td>
                    <td className="px-3 py-3 text-[13px]">{c.usedBy.length ? c.usedBy.map((u, i) => <span key={u}>{i > 0 && ', '}<Link to={`/instancias/${u}`} className="text-accent hover:underline">{u}</Link></span>) : <span className="text-muted">ninguém</span>}</td>
                    <td className="hidden px-3 py-3 text-muted sm:table-cell">{relativeTime(c.updatedAt)}</td>
                    <td className="px-3 py-3 text-right whitespace-nowrap">{can.admin && (<><IconButton label="Editar" onClick={() => setEdit(c)}><Pencil size={15} /></IconButton><IconButton label="Excluir" onClick={() => (setDelError(null), setDel(c))}><Trash2 size={15} /></IconButton></>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {edit && <ConnectionModal conn={edit === 'new' ? undefined : edit} onClose={() => setEdit(null)} />}
      <ConfirmDialog open={!!del} danger title={`Excluir “${del?.name}”?`} confirmLabel="Excluir" loading={deleteConnection.isPending} onClose={() => setDel(null)} onConfirm={() => del && deleteConnection.mutate(del.id, { onSuccess: () => { toast.ok('Conexão excluída.'); setDel(null); }, onError: (e) => setDelError(e.message) })}>
        Os segredos guardados serão apagados. {delError && <span className="mt-2 block rounded-lg bg-danger-soft px-3 py-2 text-danger">{delError}</span>}
      </ConfirmDialog>
    </>
  );
}

function ConnectionModal({ conn, onClose }: { conn?: ConnectionView; onClose: () => void }) {
  const automations = useAutomations();
  const { saveConnection } = useActions();
  const toast = useToast();
  const editing = !!conn;
  const [system, setSystem] = useState(conn?.system ?? '');
  const [name, setName] = useState(conn?.name ?? '');
  const [cid, setCid] = useState('');
  const [rows, setRows] = useState<Array<{ key: string; value: string; fixed?: boolean }>>(conn ? conn.secretKeys.map((k) => ({ key: k, value: '', fixed: true })) : [{ key: 'token', value: '' }]);
  const [cfg, setCfg] = useState(conn && Object.keys(conn.config).length ? JSON.stringify(conn.config, null, 2) : '');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [system, name]);
  const systems = [...new Set(automations.data?.items.flatMap((a) => Object.values(a.connections).flatMap((c) => c.systems)) ?? [])].sort();

  const submit = () => {
    setError(null);
    let config: unknown;
    if (cfg.trim()) {
      try { config = JSON.parse(cfg); } catch { return setError('A configuração precisa ser um JSON válido (ou ficar vazia).'); }
    }
    const secrets = Object.fromEntries(rows.filter((r) => r.key.trim() && r.value.trim()).map((r) => [r.key.trim(), r.value]));
    if (!editing && !Object.keys(secrets).length) return setError('Informe ao menos um segredo, por exemplo o token.');
    const body: Record<string, unknown> = { name: name.trim(), secrets };
    if (cfg.trim() || editing) body.config = config ?? {};
    if (!editing) { body.system = system.trim(); if (cid.trim()) body.id = cid.trim(); }
    saveConnection.mutate({ id: conn?.id, body }, { onSuccess: () => { toast.ok(editing ? 'Conexão salva.' : 'Conexão criada.'); onClose(); }, onError: (e) => setError(e.message) });
  };

  return (
    <Modal open onClose={onClose} wide title={editing ? `Editar conexão · ${conn!.name}` : 'Nova conexão'}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button variant="primary" loading={saveConnection.isPending} disabled={!name.trim() || (!editing && !system.trim())} onClick={submit}>{editing ? 'Salvar' : 'Criar conexão'}</Button></>}>
      <form className="space-y-4" onSubmit={(e) => (e.preventDefault(), submit())}>
        {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Sistema" required hint={editing ? 'O sistema não pode ser trocado.' : 'Ex.: feegow, amplimed, all4clinic, asasaude, infinitecrm'}>{(id) => (<><Input id={id} list="sistemas" value={system} disabled={editing} onChange={(e) => setSystem(e.target.value)} /><datalist id="sistemas">{systems.map((s) => <option key={s} value={s} />)}</datalist></>)}</Field>
          <Field label="Nome" required>{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Feegow · Clínica Dorta" />}</Field>
          {!editing && <Field label="Id (opcional)" hint="Gerado a partir do nome se ficar vazio." className="sm:col-span-2">{(id) => <Input id={id} className="font-mono" value={cid} onChange={(e) => setCid(e.target.value)} placeholder="feegow-clinica-dorta" />}</Field>}
        </div>
        <div>
          <p className="mb-1 text-[13px] font-medium">Segredos</p>
          <p className="mb-2 text-xs text-muted">{editing ? 'Preencha só o que quer trocar; vazio mantém o valor atual.' : 'Nome e valor. Quase sempre é só o “token”.'}</p>
          <div className="space-y-2">
            {rows.map((r, i) => (
              <div key={i} className="flex gap-2">
                <Input value={r.key} disabled={r.fixed} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)))} className="!w-32 shrink-0 font-mono" aria-label="Nome do segredo" placeholder="token" />
                <Input type="password" autoComplete="new-password" value={r.value} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} placeholder={r.fixed ? '•••••••• (vazio = manter)' : 'valor'} aria-label={`Valor de ${r.key || 'segredo'}`} />
                {!r.fixed && <IconButton label="Remover" onClick={() => setRows(rows.filter((_, j) => j !== i))}><X size={16} /></IconButton>}
              </div>
            ))}
          </div>
          <Button size="sm" variant="ghost" className="mt-2" icon={<Plus size={14} />} onClick={() => setRows([...rows, { key: '', value: '' }])}>Adicionar segredo</Button>
        </div>
        <Field label="Configuração (opcional, JSON)" hint='Dados não secretos. Ex.: {"baseUrl": "https://api.crm.exemplo.com"}'>{(id) => <Textarea id={id} rows={3} value={cfg} onChange={(e) => setCfg(e.target.value)} placeholder="{}" />}</Field>
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}
