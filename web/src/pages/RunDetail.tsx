import { AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, Download, Radio, Search as SearchIcon, XCircle } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useActions, useCan, useRun, useRunErrors, useRunEvents, useRunItems } from '../api/queries';
import type { EventRow, ItemStatus, RunDetail as RunDetailData } from '../api/types';
import { JsonView } from '../components/JsonView';
import { ProgressBar } from '../components/RunTable';
import { ItemBadge, LevelBadge, StatusBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { Button, Card, ConfirmDialog, CopyButton, EmptyState, ErrorBox, Highlight, Input, KeyValue, Mono, Segmented, Select, SectionTitle, Skeleton, Spinner, Tabs } from '../components/ui';
import { cn } from '../lib/cn';
import { formatDateTime, formatDuration, formatNumber, formatShort, formatTime, TRIGGER_LABEL } from '../lib/format';
import { useDebounced, useTitle, useUrlState } from '../lib/hooks';

type Tab = 'linha' | 'http' | 'itens' | 'erros' | 'dados';
const LABELS: Record<string, string> = { fetched: 'Registros lidos', toSync: 'A sincronizar', synced: 'Sincronizados', failed: 'Falhas', duplicates: 'Duplicados', durationMs: 'Duração interna', prontuario: 'Prontuário', dryRun: 'Somente leitura', sample: 'Amostra', skipped: 'Descartados', aborted: 'Interrompida', enviados: 'Enviados', consultas: 'Consultas', motivo: 'Motivo', url: 'URL', status: 'Status do pipeline' };
const humanize = (k: string) => LABELS[k] ?? k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

export function RunDetail() {
  const { id = '' } = useParams();
  const run = useRun(id);
  const toast = useToast();
  const actions = useActions();
  const can = useCan();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [u, set] = useUrlState({ aba: '', q: '', nivel: '', tipo: '', is: '' });
  const r = run.data;
  useTitle(r ? `${r.automationName} · execução` : 'Execução');

  if (run.error) return <ErrorBox error={run.error} onRetry={() => run.refetch()} />;
  if (!r) return <div className="space-y-4"><Skeleton className="h-8 w-64" /><Skeleton className="h-40" /><Skeleton className="h-72" /></div>;

  const live = r.status === 'running' || r.status === 'queued' || r.live;
  const errCount = (r.eventCounts.error ?? 0);
  const problem = ['failed', 'partial', 'interrupted'].includes(r.status) && (r.itemsFailed > 0 || errCount > 0 || !!r.error);
  const tab = (u.aba || (problem ? 'erros' : 'linha')) as Tab;
  const totalItems = r.itemsOk + r.itemsFailed + r.itemsSkipped;

  return (
    <>
      <Link to="/execucoes" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg"><ArrowLeft size={15} /> Execuções</Link>

      <Card className="mb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{r.automationName}</h1>
              <StatusBadge status={r.status} />
              {live && <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-xs font-medium text-accent"><Radio size={12} className="pulse-dot" /> ao vivo</span>}
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted">
              <Mono>{r.id}</Mono><CopyButton text={r.id} label="" className="!px-1" />
            </p>
          </div>
 {live && can.operate && <Button variant="danger" size="sm" icon={<XCircle size={15} />} onClick={() => setConfirmCancel(true)}>Cancelar execução</Button>}
        </div>

        <div className="mt-4 grid gap-x-8 gap-y-3 border-t pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <Fact label="Escopo / instância" value={r.scope ?? r.instanceName ?? '—'} sub={r.instanceId ? <Link className="text-accent hover:underline" to={`/instancias/${r.instanceId}`}>{r.instanceName}</Link> : 'Execução avulsa'} />
          <Fact label="Gatilho" value={TRIGGER_LABEL[r.trigger] ?? r.trigger} sub={r.automationVersion ? `versão ${r.automationVersion}` : undefined} />
          <Fact label="Início" value={formatDateTime(r.startedAt ?? r.createdAt)} sub={r.finishedAt ? `fim ${formatDateTime(r.finishedAt)}` : live ? 'em andamento' : undefined} />
          <Fact label="Duração" value={live ? formatDuration(Date.now() - (r.startedAt ?? r.createdAt)) : formatDuration(r.durationMs)} sub={totalItems ? `${formatNumber(totalItems)} itens` : undefined} />
        </div>

        {live && r.progress && <ProgressBar done={r.progress.done} total={r.progress.total} className="mt-4" />}
        {r.progress?.note && live && <p className="mt-1 text-xs text-muted">{r.progress.note}</p>}
        {r.error && (
          <div className="mt-4 flex gap-2.5 rounded-lg border border-[var(--st-failed-dot)]/30 bg-[var(--st-failed-bg)] px-3.5 py-3 text-sm text-[var(--st-failed-fg)]">
            <AlertTriangle size={17} className="mt-0.5 shrink-0" />
            <div className="min-w-0"><p className="font-medium">Motivo da falha</p><p className="mt-0.5 font-mono text-[12.5px] break-words">{r.error}</p></div>
          </div>
        )}
        <SummaryTiles result={r.result} />
      </Card>

      <Tabs<Tab>
        value={tab}
        onChange={(v) => set({ aba: v, q: '', nivel: '', tipo: '', is: '' })}
        tabs={[
          { id: 'erros', label: 'Erros', count: (r.itemsFailed || errCount) || 0, tone: 'danger' },
          { id: 'linha', label: 'Linha do tempo', count: Object.values(r.eventCounts).reduce((a, b) => a + (b ?? 0), 0) },
          { id: 'http', label: 'Chamadas HTTP' },
          { id: 'itens', label: 'Itens', count: totalItems || undefined },
          { id: 'dados', label: 'Entrada e resultado' },
        ]}
      />
      <div className="pt-4">
        {tab === 'linha' && <TimelineTab run={r} live={live} q={u.q} nivel={u.nivel} tipo={u.tipo} set={set} />}
        {tab === 'http' && <HttpTab run={r} live={live} />}
        {tab === 'itens' && <ItemsTab run={r} live={live} q={u.q} status={u.is} set={set} />}
        {tab === 'erros' && <ErrorsTab run={r} live={live} set={set} />}
        {tab === 'dados' && <DataTab run={r} />}
      </div>

      <ConfirmDialog open={confirmCancel} title="Cancelar esta execução?" confirmLabel="Cancelar execução" danger loading={actions.cancelRun.isPending} onClose={() => setConfirmCancel(false)} onConfirm={() => actions.cancelRun.mutate(r.id, { onSuccess: (x) => { toast[x.cancelled ? 'ok' : 'error'](x.cancelled ? 'Cancelamento solicitado.' : 'A execução já terminou.'); setConfirmCancel(false); }, onError: (e) => toast.error(e.message) })}>
        A execução para depois do passo atual. O que já foi enviado não é desfeito.
      </ConfirmDialog>
    </>
  );
}

function Fact({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-0.5 truncate font-medium">{value}</p>
      {sub && <p className="mt-0.5 truncate text-xs text-muted">{sub}</p>}
    </div>
  );
}

// ───────── resumo do resultado ─────────
function SummaryTiles({ result }: { result: unknown }) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const entries = Object.entries(result as Record<string, unknown>);
  const tiles: Array<[string, string]> = [];
  const warnings: string[] = [];
  for (const [k, v] of entries) {
    if (k === 'warnings' && Array.isArray(v)) warnings.push(...v.map(String));
    else if (typeof v === 'number') tiles.push([humanize(k), k.endsWith('Ms') ? formatDuration(v) : formatNumber(v)]);
    else if (typeof v === 'boolean') tiles.push([humanize(k), v ? 'sim' : 'não']);
    else if (typeof v === 'string' && v.length <= 48) tiles.push([humanize(k), v]);
    else if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length && Object.values(v).every((x) => typeof x === 'number')) tiles.push([humanize(k), Object.entries(v as Record<string, number>).map(([a, b]) => `${a.replace(/_/g, ' ')} ${b}`).join(' · ')]);
  }
  if (!tiles.length && !warnings.length) return null;
  return (
    <div className="mt-4 border-t pt-4">
      {warnings.map((w) => (
        <p key={w} className="mb-2 flex gap-2 rounded-lg bg-[var(--st-partial-bg)] px-3 py-2 text-sm text-[var(--st-partial-fg)]"><AlertTriangle size={16} className="mt-0.5 shrink-0" />{w}</p>
      ))}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {tiles.slice(0, 12).map(([k, v]) => (
          <div key={k} className="rounded-lg bg-surface-2 px-3 py-2">
            <p className="truncate text-xs text-muted">{k}</p>
            <p className="mt-0.5 truncate text-[15px] font-semibold" title={v}>{v}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

// ───────── linha do tempo ─────────
const stepTone = (m: string) => (m.startsWith('✖') ? 'text-[var(--st-failed-fg)]' : m.startsWith('✔') ? 'text-[var(--st-ok-fg)]' : m.startsWith('▶') ? 'font-medium' : '');

function TimelineTab({ run, live, q, nivel, tipo, set }: { run: RunDetailData; live: boolean; q: string; nivel: string; tipo: string; set: (p: Record<string, string>) => void }) {
  const [text, setText] = useState(q);
  const dq = useDebounced(text);
  useEffect(() => void (dq !== q && set({ q: dq })), [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  const events = useRunEvents(run.id, { level: nivel === 'error' ? 'error' : undefined, kind: tipo || undefined, q: q || undefined }, live);
  const rows = useMemo(() => (events.data?.items ?? []).filter((e) => nivel !== 'warn' || e.level === 'warn' || e.level === 'error'), [events.data, nivel]);
  const bottom = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const onScroll = () => (stick.current = window.innerHeight + window.scrollY >= document.body.scrollHeight - 160);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  useEffect(() => {
    if (live && stick.current) bottom.current?.scrollIntoView({ block: 'end' });
  }, [rows.length, live]);
  const start = run.startedAt ?? run.createdAt;

  return (
    <Card pad={false}>
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <Segmented value={(nivel || 'all') as 'all' | 'warn' | 'error'} onChange={(v) => set({ nivel: v === 'all' ? '' : v })} options={[{ id: 'all', label: 'Tudo' }, { id: 'warn', label: 'Avisos e erros' }, { id: 'error', label: 'Só erros' }]} />
        <Select value={tipo} onChange={(e) => set({ tipo: e.target.value })} className="!w-auto" aria-label="Tipo de evento">
          <option value="">Todos os tipos</option><option value="step">Etapas</option><option value="http">Chamadas HTTP</option><option value="log">Logs da automação</option><option value="system">Sistema</option>
        </Select>
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <SearchIcon size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint" />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Buscar nesta execução…" className="pl-8" aria-label="Buscar nos eventos" />
        </div>
        <span className="ml-auto text-xs text-muted">{events.isFetching && !events.isLoading ? <Spinner className="inline h-3.5 w-3.5" /> : `${formatNumber(rows.length)} eventos`}</span>
      </div>
      {events.error ? <div className="p-4"><ErrorBox error={events.error} /></div> : events.isLoading ? <div className="p-6"><Spinner /></div> : rows.length ? (
        <ol className="divide-y">
          {rows.map((e) => <EventLine key={e.id} e={e} start={start} q={q} />)}
        </ol>
      ) : <EmptyState title="Nenhum evento">{q || nivel || tipo ? 'Nada com esses filtros.' : 'Esta execução ainda não registrou eventos.'}</EmptyState>}
      <div ref={bottom} />
    </Card>
  );
}

function EventLine({ e, start, q }: { e: EventRow; start: number; q: string }) {
  const [open, setOpen] = useState(false);
  const hasData = e.data !== null && e.data !== undefined;
  return (
    <li className={cn(e.level === 'error' && 'bg-[var(--st-failed-bg)]/40', e.level === 'warn' && 'bg-[var(--st-partial-bg)]/40')}>
      <div className="flex items-start gap-3 px-4 py-2">
        <span className="w-14 shrink-0 pt-0.5 text-right font-mono text-[11.5px] text-faint tabular" title={`${formatTime(e.ts)}`}>+{Math.max(0, (e.ts - start) / 1000).toFixed(1)}s</span>
        <span className="w-12 shrink-0 pt-px"><LevelBadge level={e.level} /></span>
        <div className="min-w-0 flex-1">
          <p className={cn('text-[13.5px] break-words', e.kind === 'step' && stepTone(e.message), e.kind === 'http' && 'font-mono text-[12.5px]')}>
            {e.step && e.kind !== 'step' && <span className="mr-2 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted">{e.step}</span>}
            <Highlight text={e.message} query={q} />
          </p>
          {open && hasData && <JsonView value={e.data} className="mt-2" maxHeight={280} />}
        </div>
        {hasData && (
          <button onClick={() => setOpen(!open)} className="shrink-0 rounded p-1 text-muted hover:bg-surface-2 hover:text-fg" aria-label={open ? 'Ocultar detalhes' : 'Ver detalhes'} aria-expanded={open}>
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </button>
        )}
      </div>
    </li>
  );
}

// ───────── chamadas HTTP ─────────
interface HttpData { method?: string; url?: string; status?: number; ms?: number; attempt?: number; bytes?: number; willRetry?: boolean; error?: string; response?: string; request?: string }
const statusTone = (s?: number) => (!s ? 'failed' : s < 300 ? 'ok' : s < 400 ? 'running' : s < 500 ? 'partial' : 'failed');

function HttpTab({ run, live }: { run: RunDetailData; live: boolean }) {
  const [onlyErr, setOnlyErr] = useState(false);
  const events = useRunEvents(run.id, { kind: 'http' }, live);
  const rows = (events.data?.items ?? []).filter((e) => !onlyErr || e.level !== 'info');
  const [open, setOpen] = useState<number | null>(null);
  return (
    <Card pad={false}>
      <div className="flex items-center gap-3 border-b p-3">
        <label className="flex items-center gap-1.5 text-[13px] text-muted"><input type="checkbox" checked={onlyErr} onChange={(e) => setOnlyErr(e.target.checked)} className="accent-[var(--accent)]" />só tentativas com erro</label>
        <span className="ml-auto text-xs text-muted">{rows.length} chamadas</span>
      </div>
      {events.isLoading ? <div className="p-6"><Spinner /></div> : rows.length ? (
        <div className="scroll-thin overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2 font-medium">Hora</th><th className="px-3 py-2 font-medium">Chamada</th><th className="px-3 py-2 font-medium">Status</th><th className="px-3 py-2 text-right font-medium">Tempo</th><th className="px-3 py-2 text-right font-medium">Tentativa</th><th /></tr></thead>
            <tbody>
              {rows.map((e) => {
                const d = (e.data ?? {}) as HttpData;
                let target = d.url ?? e.message;
                try { const u = new URL(d.url ?? ''); target = u.host + u.pathname; } catch { /* mantém */ }
                const isOpen = open === e.id;
                return (
                  <Fragment key={e.id}>
                    <tr onClick={() => setOpen(isOpen ? null : e.id)} className="cursor-pointer border-b hover:bg-hover">
                      <td className="px-4 py-2 font-mono text-xs whitespace-nowrap text-muted">{formatTime(e.ts)}</td>
                      <td className="max-w-[420px] px-3 py-2"><span className="mr-2 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] font-semibold">{d.method ?? '—'}</span><span className="font-mono text-[12.5px] break-all">{target}</span></td>
                      <td className="px-3 py-2 whitespace-nowrap"><span className="font-mono text-[12.5px] font-semibold" style={{ color: `var(--st-${statusTone(d.status)}-fg)` }}>{d.status ?? 'rede'}</span>{d.willRetry && <span className="ml-1.5 text-xs text-muted">(vai repetir)</span>}</td>
                      <td className="px-3 py-2 text-right whitespace-nowrap text-muted tabular">{d.ms !== undefined ? `${d.ms} ms` : '—'}</td>
                      <td className="px-3 py-2 text-right text-muted tabular">{d.attempt ?? 1}</td>
                      <td className="px-3 py-2 text-muted">{isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</td>
                    </tr>
                    {isOpen && (
                      <tr className="border-b bg-surface-2/50">
                        <td colSpan={6} className="px-4 py-3">
                          <div className="grid gap-3 lg:grid-cols-2">
                            <div><p className="mb-1 text-xs font-medium text-muted">Requisição</p>{d.request ? <JsonView value={tryJson(d.request)} maxHeight={220} /> : <p className="text-sm text-muted">Sem corpo (ou sem erro).</p>}</div>
                            <div><p className="mb-1 text-xs font-medium text-muted">Resposta{d.bytes !== undefined ? ` · ${formatNumber(d.bytes)} bytes` : ''}</p>{d.response || d.error ? <JsonView value={d.error ? d.error : tryJson(d.response!)} maxHeight={220} /> : <p className="text-sm text-muted">Corpo guardado só quando há erro.</p>}</div>
                          </div>
                          <p className="mt-2 font-mono text-xs break-all text-muted">{d.url}</p>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : <EmptyState title="Nenhuma chamada HTTP registrada">Chamadas bem-sucedidas em laços muito longos não são guardadas (só as falhas).</EmptyState>}
    </Card>
  );
}
const tryJson = (s: string): unknown => { try { return JSON.parse(s); } catch { return s; } };

// ───────── itens (pacientes etc.) ─────────
function ItemsTab({ run, live, q, status, set }: { run: RunDetailData; live: boolean; q: string; status: string; set: (p: Record<string, string>) => void }) {
  const [text, setText] = useState(q);
  const dq = useDebounced(text);
  useEffect(() => void (dq !== q && set({ q: dq })), [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  const st = (status || undefined) as ItemStatus | undefined;
  const items = useRunItems(run.id, { status: st, q: q || undefined }, live);
  const rows = items.data?.items ?? [];
  const csv = `/api/runs/${run.id}/items.csv${st ? `?status=${st}` : ''}`;
  const chips: Array<{ id: string; label: string; n: number }> = [
    { id: '', label: 'Todos', n: run.itemsOk + run.itemsFailed + run.itemsSkipped },
    { id: 'failed', label: 'Falhas', n: run.itemsFailed },
    { id: 'skipped', label: 'Descartados', n: run.itemsSkipped },
    { id: 'ok', label: 'OK', n: run.itemsOk },
  ];
  return (
    <Card pad={false}>
      <div className="flex flex-wrap items-center gap-2 border-b p-3">
        <div className="flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <button key={c.id} onClick={() => set({ is: c.id })} aria-pressed={status === c.id} className={cn('rounded-full border px-2.5 py-1 text-[13px] transition-colors', status === c.id ? 'border-accent bg-accent-soft font-medium text-accent' : 'text-muted hover:bg-surface-2')}>{c.label} <span className="tabular opacity-70">{formatNumber(c.n)}</span></button>
          ))}
        </div>
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <SearchIcon size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint" />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Nome, telefone, CPF ou erro…" className="pl-8" aria-label="Buscar nos itens" />
        </div>
        <a href={csv} className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-lg border border-border-strong bg-surface px-2.5 text-[13px] font-medium shadow-sm hover:bg-hover"><Download size={14} /> Exportar CSV</a>
      </div>
      {items.isLoading ? <div className="p-6"><Spinner /></div> : rows.length ? (
        <>
          <div className="scroll-thin overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b text-left text-xs text-muted"><th className="px-4 py-2 font-medium">Status</th><th className="px-3 py-2 font-medium">Chave</th><th className="px-3 py-2 font-medium">Nome</th><th className="px-3 py-2 font-medium">Detalhe</th><th className="px-3 py-2 font-medium">Erro / motivo</th></tr></thead>
              <tbody>
                {rows.map((i) => (
                  <tr key={i.id} className="border-b last:border-0 hover:bg-hover">
                    <td className="px-4 py-2"><ItemBadge status={i.status} /></td>
                    <td className="px-3 py-2"><Mono className="text-muted"><Highlight text={i.key} query={q} /></Mono></td>
                    <td className="px-3 py-2 font-medium"><Highlight text={i.label ?? '—'} query={q} /></td>
                    <td className="px-3 py-2 text-muted tabular"><Highlight text={i.detail ?? ''} query={q} /></td>
                    <td className="max-w-[360px] px-3 py-2 text-[13px] break-words text-[var(--st-failed-fg)]"><Highlight text={i.error ?? ''} query={q} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length >= 2000 && <p className="border-t px-4 py-2.5 text-xs text-muted">Mostrando os 2.000 primeiros. Use a busca ou o CSV para o restante.</p>}
        </>
      ) : <EmptyState title="Nenhum item">{q || status ? 'Nada com esses filtros.' : 'Esta automação não registra itens individuais, ou ainda não processou nenhum.'}</EmptyState>}
    </Card>
  );
}

// ───────── erros agrupados ─────────
function ErrorsTab({ run, live, set }: { run: RunDetailData; live: boolean; set: (p: Record<string, string>) => void }) {
  const errors = useRunErrors(run.id, live);
  const groups = errors.data?.items ?? [];
  if (errors.isLoading) return <div className="p-6"><Spinner /></div>;
  if (!groups.length && !run.error) return <Card><EmptyState icon={<AlertTriangle size={20} />} title="Nenhum erro nesta execução">Quando algo falhar, os erros aparecem aqui agrupados por mensagem parecida.</EmptyState></Card>;
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">{groups.length} {groups.length === 1 ? 'tipo de erro' : 'tipos de erro'}. Mensagens parecidas são agrupadas (ids e números longos viram <Mono>&lt;n&gt;</Mono>).</p>
      {groups.map((g, i) => (
        <Card key={i} className="flex gap-4">
          <div className="flex w-14 shrink-0 flex-col items-center"><span className="text-2xl font-semibold text-[var(--st-failed-fg)]">{formatNumber(g.count)}</span><span className="text-[11px] text-muted">{g.count === 1 ? 'vez' : 'vezes'}</span></div>
          <div className="min-w-0 flex-1">
            <p className="font-mono text-[13px] break-words">{g.message}</p>
            <p className="mt-1 text-xs text-muted">{g.source === 'item' ? 'Falha em itens (pacientes)' : 'Evento de erro'} · {formatShort(g.firstAt)}{g.lastAt !== g.firstAt ? ` até ${formatShort(g.lastAt)}` : ''}</p>
            {g.source === 'item' ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {g.samples.map((s) => (
                  <button key={s.key} onClick={() => set({ aba: 'itens', q: s.key ?? '', is: 'failed' })} className="rounded-full border bg-surface-2 px-2.5 py-0.5 text-xs hover:border-accent hover:text-accent" title="Ver este item">{s.label ? `${s.label} · ` : ''}<span className="font-mono">{s.key}</span></button>
                ))}
                {g.count > g.samples.length && <button onClick={() => set({ aba: 'itens', is: 'failed', q: '' })} className="text-xs font-medium text-accent hover:underline">ver todos os {formatNumber(g.count)}</button>}
              </div>
            ) : (
              <button onClick={() => set({ aba: 'linha', nivel: 'error', q: '' })} className="mt-2 text-xs font-medium text-accent hover:underline">ver na linha do tempo</button>
            )}
          </div>
        </Card>
      ))}
    </div>
  );
}

// ───────── entrada e resultado ─────────
function DataTab({ run }: { run: RunDetailData }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <SectionTitle>Entrada recebida</SectionTitle>
        <p className="mb-2 text-xs text-muted">Segredos (tokens, senhas) aparecem como <Mono>[censurado]</Mono>.</p>
        <JsonView value={run.input ?? {}} maxHeight={420} />
      </Card>
      <Card>
        <SectionTitle>Resultado completo</SectionTitle>
        {run.result ? <JsonView value={run.result} maxHeight={420} /> : <p className="text-sm text-muted">Sem resultado registrado.</p>}
        <div className="mt-4">
          <KeyValue items={[['Execução', <Mono key="i">{run.id}</Mono>], ['Automação', `${run.automationName} (${run.automationId})`], ['Versão', run.automationVersion ?? '—'], ['Criada em', formatDateTime(run.createdAt)], ...(run.parentRunId ? ([['Origem', <Link key="p" className="text-accent hover:underline" to={`/execucoes/${run.parentRunId}`}>execução anterior</Link>]] as Array<[string, React.ReactNode]>) : [])]} />
        </div>
      </Card>
    </div>
  );
}
