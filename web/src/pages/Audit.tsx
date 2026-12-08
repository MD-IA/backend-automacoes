import { ShieldCheck } from 'lucide-react';
import { useAudit, useCan } from '../api/queries';
import { Card, EmptyState, ErrorBox, Input, Mono, PageHeader, Skeleton } from '../components/ui';
import { formatDateTime, relativeTime } from '../lib/format';
import { useDebounced, useTitle, useUrlState } from '../lib/hooks';

const ACTION_LABEL: Record<string, string> = {
  login: 'Entrou',
  'login.falha': 'Tentativa de login falhou',
  logout: 'Saiu',
  'senha.trocada': 'Trocou a senha',
  'instancia.criada': 'Criou instância',
  'instancia.alterada': 'Alterou instância',
  'instancia.apagada': 'Excluiu instância',
  'instancia.ligada': 'Ligou instância',
  'instancia.desligada': 'Desligou instância',
  'instancia.token-trocado': 'Trocou o token do webhook',
  'execucao.disparada': 'Disparou execução',
  'execucao.cancelada': 'Cancelou execução',
  'execucao.csv-exportado': 'Exportou CSV (dados de pacientes)',
  'conexao.criada': 'Criou Conexão',
  'conexao.alterada': 'Alterou Conexão',
  'conexao.apagada': 'Excluiu Conexão',
  'usuario.criado': 'Criou usuário',
  'usuario.perfil': 'Mudou perfil de usuário',
  'usuario.mfa-ligado': 'Ligou MFA',
  'usuario.mfa-desligado': 'Desligou MFA',
  'usuario.desativado': 'Desativou usuário',
  'usuario.reativado': 'Reativou usuário',
  'usuario.removido': 'Removeu usuário',
  'chave.rotacionada': 'Rotacionou a chave mestra',
};

export function AuditPage() {
  useTitle('Auditoria');
  const can = useCan();
  const [f, set] = useUrlState({ user: '', action: '' });
  const user = useDebounced(f.user);
  const action = useDebounced(f.action);
  const q = useAudit({ user: user || undefined, action: action || undefined });
  if (!can.admin) return <EmptyState icon={<ShieldCheck size={20} />} title="Restrito">Só administradores veem a auditoria.</EmptyState>;
  return (
    <>
      <PageHeader title="Auditoria" subtitle="Quem fez o quê: logins, alterações de Conexões e instâncias, disparos, cancelamentos e exportações de dados. Ações feitas pelo terminal (ctl) aparecem como “ctl”." />
      <Card className="mb-4">
        <div className="grid gap-2.5 sm:grid-cols-2">
          <Input value={f.user} onChange={(e) => set({ user: e.target.value })} placeholder="Usuário (exato)" aria-label="Usuário" />
          <Input value={f.action} onChange={(e) => set({ action: e.target.value })} placeholder="Ação (ex.: conexao, login, execucao.csv)" aria-label="Ação" />
        </div>
      </Card>
      <Card pad={false}>
        {q.error ? (
          <div className="p-4"><ErrorBox error={q.error} onRetry={() => q.refetch()} /></div>
        ) : q.isLoading ? (
          <div className="space-y-2 p-4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-9" />)}</div>
        ) : q.data?.items.length ? (
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2.5 font-medium">Quando</th><th className="px-3 py-2.5 font-medium">Usuário</th><th className="px-3 py-2.5 font-medium">Ação</th><th className="px-3 py-2.5 font-medium">Alvo</th><th className="hidden px-3 py-2.5 font-medium lg:table-cell">Detalhes</th><th className="hidden px-3 py-2.5 font-medium md:table-cell">IP</th></tr></thead>
              <tbody>
                {q.data.items.map((a) => (
                  <tr key={a.id} className="border-b last:border-0">
                    <td className="px-4 py-2.5 whitespace-nowrap text-muted" title={formatDateTime(a.ts)}>{relativeTime(a.ts)}</td>
                    <td className="px-3 py-2.5 font-medium">{a.username ?? '—'}</td>
                    <td className={a.action === 'login.falha' ? 'px-3 py-2.5 text-danger' : 'px-3 py-2.5'}>{ACTION_LABEL[a.action] ?? a.action}</td>
                    <td className="px-3 py-2.5">{a.target ? <Mono>{a.target}</Mono> : '—'}</td>
                    <td className="hidden max-w-[360px] truncate px-3 py-2.5 font-mono text-xs text-muted lg:table-cell" title={a.details ? JSON.stringify(a.details) : ''}>{a.details ? JSON.stringify(a.details) : ''}</td>
                    <td className="hidden px-3 py-2.5 font-mono text-xs text-muted md:table-cell">{a.ip ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState icon={<ShieldCheck size={20} />} title="Nada registrado">Nenhuma ação encontrada com esses filtros.</EmptyState>
        )}
      </Card>
    </>
  );
}
