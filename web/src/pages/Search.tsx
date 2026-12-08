import { Search as SearchIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAutomations, useSearch } from '../api/queries';
import { ItemBadge, LevelBadge, StatusBadge } from '../components/StatusBadge';
import { Card, EmptyState, ErrorBox, Highlight, Input, PageHeader, Segmented, Select, Spinner } from '../components/ui';
import { formatShort, relativeTime } from '../lib/format';
import { useDebounced, useTitle, useUrlState } from '../lib/hooks';

const PERIODS: Record<string, number> = { '': 0, '24h': 86_400_000, '7d': 7 * 86_400_000 };

export function SearchPage() {
  useTitle('Busca nos logs');
  const [u, set] = useUrlState({ q: '', em: 'itens', automacao: '', nivel: '', periodo: '' });
  const [text, setText] = useState(u.q);
  const dq = useDebounced(text, 350);
  useEffect(() => void (dq !== u.q && set({ q: dq })), [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setText(u.q), [u.q]);
  const automations = useAutomations();
  const since = PERIODS[u.periodo] ? Date.now() - PERIODS[u.periodo]! : undefined;
  const res = useSearch({ q: u.q, in: u.em as 'items' | 'events', automation: u.automacao || undefined, level: u.nivel || undefined, since: since ? Math.floor(since / 60_000) * 60_000 : undefined });
  const hits = res.data?.items ?? [];
  const enabled = u.q.trim().length >= 2;
  const name = (id: string) => automations.data?.items.find((a) => a.id === id)?.name ?? id;

  return (
    <>
      <PageHeader title="Busca nos logs" subtitle="Procure um paciente, um telefone (com ou sem máscara), um CPF ou um pedaço de mensagem de erro em tudo o que foi guardado." />
      <Card className="mb-4 space-y-3">
        <div className="relative">
          <SearchIcon size={16} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-faint" />
          <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="Ex.: Maria Souza · (38) 99956-6564 · telefone inválido" className="!h-11 pl-10 !text-[15px]" aria-label="Texto da busca" />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented value={u.em as 'items' | 'events'} onChange={(v) => set({ em: v, nivel: '' })} options={[{ id: 'items', label: 'Pacientes e itens' }, { id: 'events', label: 'Logs e erros' }]} />
          <Select value={u.automacao} onChange={(e) => set({ automacao: e.target.value })} className="!w-auto" aria-label="Automação">
            <option value="">Todas as automações</option>
            {automations.data?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select>
          {u.em === 'events' && (
            <Select value={u.nivel} onChange={(e) => set({ nivel: e.target.value })} className="!w-auto" aria-label="Nível">
              <option value="">Qualquer nível</option><option value="error">Só erros</option><option value="warn">Só avisos</option><option value="info">Só informações</option>
            </Select>
          )}
          <Select value={u.periodo} onChange={(e) => set({ periodo: e.target.value })} className="!w-auto" aria-label="Período">
            <option value="">Todo o período (30 dias)</option><option value="24h">Últimas 24 h</option><option value="7d">Últimos 7 dias</option>
          </Select>
          {res.isFetching && <Spinner className="h-4 w-4" />}
        </div>
      </Card>

      {!enabled ? (
        <Card><EmptyState icon={<SearchIcon size={20} />} title="Digite ao menos 2 caracteres">A busca ignora acentos e maiúsculas. Para telefone e CPF pode digitar com ou sem pontuação.</EmptyState></Card>
      ) : res.error ? (
        <ErrorBox error={res.error} onRetry={() => res.refetch()} />
      ) : res.isLoading ? (
        <div className="p-8 text-center"><Spinner /></div>
      ) : !hits.length ? (
        <Card><EmptyState title="Nada encontrado">Nenhum resultado para “{u.q}” {u.em === 'items' ? 'em pacientes e itens' : 'em logs e erros'} nos últimos 30 dias.{u.em === 'items' ? ' Tente buscar também em “Logs e erros”.' : ' Tente em “Pacientes e itens”.'}</EmptyState></Card>
      ) : (
        <Card pad={false}>
          <p className="border-b px-4 py-2.5 text-xs text-muted">{hits.length}{hits.length >= 200 ? '+' : ''} resultados · mais recentes primeiro</p>
          <ul className="divide-y">
            {hits.map((h) => (
              <li key={`${u.em}-${h.id}`}>
                <Link to={`/execucoes/${h.runId}${u.em === 'items' && h.key ? `?aba=itens&q=${encodeURIComponent(h.key)}` : u.em === 'events' ? `?aba=linha&q=${encodeURIComponent(u.q)}` : ''}`} className="block px-4 py-3 hover:bg-hover">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {u.em === 'items' && h.status ? <ItemBadge status={h.status} /> : h.level ? <LevelBadge level={h.level} /> : null}
                    <span className="min-w-0 flex-1 text-sm">
                      {u.em === 'items' ? (
                        <>
                          <span className="font-medium"><Highlight text={h.label ?? '(sem nome)'} query={u.q} /></span>
                          <span className="ml-2 text-muted tabular"><Highlight text={h.detail ?? ''} query={u.q} /></span>
                          <span className="ml-2 font-mono text-xs text-faint"><Highlight text={h.key ?? ''} query={u.q} /></span>
                        </>
                      ) : <span className="break-words"><Highlight text={h.message ?? ''} query={u.q} /></span>}
                    </span>
                    <span className="shrink-0 text-xs text-muted" title={formatShort(h.ts)}>{relativeTime(h.ts)}</span>
                  </div>
                  {u.em === 'items' && h.error && <p className="mt-1 text-[13px] text-[var(--st-failed-fg)]"><Highlight text={h.error} query={u.q} /></p>}
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted">
                    <span>{name(h.automationId)}</span>{h.scope && <span>· {h.scope}</span>}{h.runStatus && <span className="inline-flex items-center gap-1">· execução <StatusBadge status={h.runStatus} /></span>}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
