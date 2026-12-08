import clsx from "clsx";
import { ArrowLeft, Ban, ChevronDown, ChevronRight, Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { toast } from "sonner";
import AdminLayout from "../components/AdminLayout";
import { ProgressBar, StatusBadge, TriggerLabel } from "../components/RunBits";
import { Button, Card, EmptyState, Input, Select, Spinner } from "../components/ui";
import {
  fmtDate,
  fmtDuration,
  hubDownload,
  hubGet,
  hubPost,
  isActive,
  type ErrorGroup,
  type EventLevel,
  type ItemStatus,
  type RunDetail,
  type RunEvent,
  type RunItem,
} from "../lib/hub";

type Tab = "events" | "items" | "errors";

const LEVEL_STYLE: Record<EventLevel, string> = {
  debug: "text-slate-400",
  info: "text-slate-700",
  warn: "text-amber-700",
  error: "text-red-700",
};

const timeFmt = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export default function ExecucaoDetalhe() {
  const { id = "" } = useParams();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("events");
  const [cancelling, setCancelling] = useState(false);

  const loadRun = useCallback(async () => {
    try {
      setRun(await hubGet<RunDetail>(`/api/runs/${encodeURIComponent(id)}`));
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [id]);

  useEffect(() => {
    loadRun();
  }, [loadRun]);

  const live = !!run && (run.live || isActive(run.status));
  useEffect(() => {
    if (!live) return;
    const t = setInterval(loadRun, 2500);
    return () => clearInterval(t);
  }, [live, loadRun]);

  const cancel = async () => {
    setCancelling(true);
    try {
      const r = await hubPost<{ cancelled: boolean }>(`/api/runs/${encodeURIComponent(id)}/cancel`);
      r.cancelled ? toast.success("Cancelamento pedido. A execução para no próximo ponto seguro.") : toast.info("A execução já tinha terminado");
      loadRun();
    } catch (err) {
      toast.error("Não foi possível cancelar", { description: (err as Error).message });
    } finally {
      setCancelling(false);
    }
  };

  if (error && !run) {
    return (
      <AdminLayout title="Execução">
        <Card><p className="px-6 py-12 text-center text-sm text-red-600">{error}</p></Card>
      </AdminLayout>
    );
  }
  if (!run) {
    return <AdminLayout title="Execução"><div className="grid place-items-center py-20"><Spinner /></div></AdminLayout>;
  }

  const errorCount = (run.eventCounts.error ?? 0) + run.itemsFailed;

  return (
    <AdminLayout
      title={run.automationName}
      subtitle={`Execução ${run.id}`}
      actions={
        <div className="flex gap-2">
          <Link to="/execucoes"><Button variant="outline"><ArrowLeft className="h-4 w-4" /> Execuções</Button></Link>
          {live && (
            <Button variant="danger" onClick={cancel} disabled={cancelling}>
              <Ban className="h-4 w-4" /> {cancelling ? "Cancelando..." : "Cancelar"}
            </Button>
          )}
        </div>
      }
    >
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="h-fit p-5">
          <dl className="space-y-3 text-sm">
            <Row label="Status"><StatusBadge status={run.status} /></Row>
            <Row label="Conta">
              {run.scope ? <Link className="font-mono hover:text-brand-700" to={`/automacoes/${encodeURIComponent(run.scope)}`}>{run.scope}</Link> : "—"}
            </Row>
            <Row label="Gatilho"><TriggerLabel trigger={run.trigger} /></Row>
            <Row label="Início">{fmtDate(run.startedAt ?? run.createdAt)}</Row>
            <Row label="Fim">{fmtDate(run.finishedAt)}</Row>
            <Row label="Duração">{live ? "em andamento" : fmtDuration(run.durationMs)}</Row>
            <Row label="Itens">
              <span className="text-emerald-700">{run.itemsOk} ok</span>
              {run.itemsFailed > 0 && <span className="text-red-600"> · {run.itemsFailed} com erro</span>}
              {run.itemsSkipped > 0 && <span className="text-slate-500"> · {run.itemsSkipped} pulados</span>}
            </Row>
            <Row label="Versão">{run.automationVersion ?? "—"}</Row>
            {run.parentRunId && <Row label="Origem"><Link className="font-mono text-xs hover:text-brand-700" to={`/execucoes/${run.parentRunId}`}>{run.parentRunId.slice(0, 8)}</Link></Row>}
          </dl>
          {live && run.progress && <div className="mt-5"><ProgressBar done={run.progress.done} total={run.progress.total} />{run.progress.note && <p className="mt-1 text-xs text-slate-500">{run.progress.note}</p>}</div>}
          {run.error && <p className="mt-5 rounded-xl bg-red-50 p-3 text-sm text-red-700">{run.error}</p>}
          {run.result !== null && run.result !== undefined && <JsonBlock title="Resultado" value={run.result} open />}
          {run.input !== null && run.input !== undefined && <JsonBlock title="Dados recebidos" value={run.input} />}
        </Card>

        <Card className="lg:col-span-2">
          <div className="flex gap-1 border-b border-slate-100 p-2">
            {([
              ["events", "Linha do tempo"],
              ["items", `Itens (${run.itemsOk + run.itemsFailed + run.itemsSkipped})`],
              ["errors", `Erros (${errorCount})`],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setTab(k)}
                className={clsx("rounded-lg px-3 py-1.5 text-sm font-medium transition", tab === k ? "bg-brand-50 text-brand-700" : "text-slate-500 hover:text-slate-900")}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "events" && <Events runId={run.id} live={live} />}
          {tab === "items" && <Items runId={run.id} live={live} />}
          {tab === "errors" && <Errors runId={run.id} />}
        </Card>
      </div>
    </AdminLayout>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="text-slate-500">{label}</dt>
      <dd className="text-right">{children}</dd>
    </div>
  );
}

function JsonBlock({ title, value, open: initial = false }: { title: string; value: unknown; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="mt-5">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-1 text-sm font-medium text-slate-700">
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {title}
      </button>
      {open && <pre className="mt-2 max-h-80 overflow-auto rounded-xl bg-slate-50 p-3 text-xs text-slate-700">{JSON.stringify(value, null, 2)}</pre>}
    </div>
  );
}

function Events({ runId, live }: { runId: string; live: boolean }) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [level, setLevel] = useState<"" | EventLevel>("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const lastId = useRef(0);

  const fetchMore = useCallback(
    async (reset: boolean) => {
      const after = reset ? 0 : lastId.current;
      const r = await hubGet<{ items: RunEvent[]; lastId: number }>(`/api/runs/${encodeURIComponent(runId)}/events`, { after, level, q: query, limit: 2000 });
      lastId.current = r.lastId;
      setEvents((prev) => (reset ? r.items : [...prev, ...r.items]));
    },
    [runId, level, query],
  );

  useEffect(() => {
    setLoading(true);
    fetchMore(true).catch((err) => toast.error("Erro ao carregar a linha do tempo", { description: (err as Error).message })).finally(() => setLoading(false));
  }, [fetchMore]);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => fetchMore(false).catch(() => undefined), 2500);
    return () => clearInterval(t);
  }, [live, fetchMore]);

  return (
    <div>
      <div className="flex flex-wrap gap-2 border-b border-slate-100 p-3">
        <div className="w-40 shrink-0"><Select value={level} onChange={(e) => setLevel(e.target.value as "" | EventLevel)}>
          <option value="">Todos os níveis</option>
          <option value="info">Info ou acima</option>
          <option value="warn">Avisos e erros</option>
          <option value="error">Só erros</option>
          <option value="debug">Debug</option>
        </Select></div>
        <form className="flex-1" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filtrar mensagens (Enter)" />
        </form>
      </div>
      {loading ? (
        <div className="grid place-items-center py-12"><Spinner /></div>
      ) : events.length === 0 ? (
        <EmptyState message="Nenhum evento" />
      ) : (
        <ol className="max-h-[70vh] divide-y divide-slate-100 overflow-auto font-mono text-xs">
          {events.map((e) => {
            const hasData = e.data !== null && e.data !== undefined;
            const isOpen = expanded.has(e.id);
            return (
              <li key={e.id} className={clsx("px-4 py-2", e.kind === "step" && "bg-slate-50/70")}>
                <button
                  className="flex w-full items-start gap-3 text-left"
                  disabled={!hasData}
                  onClick={() => setExpanded((prev) => { const n = new Set(prev); n.has(e.id) ? n.delete(e.id) : n.add(e.id); return n; })}
                >
                  <span className="shrink-0 text-slate-400">{timeFmt.format(new Date(e.ts))}</span>
                  <span className={clsx("w-10 shrink-0 uppercase", LEVEL_STYLE[e.level])}>{e.level}</span>
                  <span className={clsx("min-w-0 flex-1 break-words", LEVEL_STYLE[e.level], e.kind === "step" && "font-semibold")}>
                    {e.step && e.kind !== "step" && <span className="text-slate-400">[{e.step}] </span>}
                    {e.message}
                  </span>
                  {hasData && (isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />)}
                </button>
                {isOpen && <pre className="mt-2 overflow-auto rounded-lg bg-slate-50 p-2 text-slate-600">{JSON.stringify(e.data, null, 2)}</pre>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function Items({ runId, live }: { runId: string; live: boolean }) {
  const [items, setItems] = useState<RunItem[]>([]);
  const [status, setStatus] = useState<"" | ItemStatus>("");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const r = await hubGet<{ items: RunItem[] }>(`/api/runs/${encodeURIComponent(runId)}/items`, { status, q: query, limit: 2000 });
    setItems(r.items);
  }, [runId, status, query]);

  useEffect(() => {
    setLoading(true);
    load().catch((err) => toast.error("Erro ao carregar os itens", { description: (err as Error).message })).finally(() => setLoading(false));
  }, [load]);

  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => load().catch(() => undefined), 4000);
    return () => clearInterval(t);
  }, [live, load]);

  const download = () =>
    hubDownload(`/api/runs/${encodeURIComponent(runId)}/items.csv${status ? `?status=${status}` : ""}`, `execucao-${runId.slice(0, 8)}.csv`).catch((err) =>
      toast.error("Erro ao baixar o CSV", { description: (err as Error).message }),
    );

  return (
    <div>
      <div className="flex flex-wrap gap-2 border-b border-slate-100 p-3">
        <div className="w-40 shrink-0"><Select value={status} onChange={(e) => setStatus(e.target.value as "" | ItemStatus)}>
          <option value="">Todos</option>
          <option value="ok">Ok</option>
          <option value="failed">Com erro</option>
          <option value="skipped">Pulados</option>
        </Select></div>
        <form className="flex-1" onSubmit={(e) => { e.preventDefault(); setQuery(q.trim()); }}>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar por nome, telefone, ID… (Enter)" />
        </form>
        <Button variant="outline" onClick={download}><Download className="h-4 w-4" /> CSV</Button>
      </div>
      {loading ? (
        <div className="grid place-items-center py-12"><Spinner /></div>
      ) : items.length === 0 ? (
        <EmptyState message="Nenhum item" />
      ) : (
        <div className="max-h-[70vh] overflow-auto">
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-white">
              <tr className="border-b border-slate-100 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-4 py-2">Status</th>
                <th className="px-3 py-2">Item</th>
                <th className="px-3 py-2">Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id} className="border-b border-slate-100 align-top">
                  <td className="px-4 py-2">
                    <span className={clsx("text-xs font-medium", i.status === "ok" && "text-emerald-700", i.status === "failed" && "text-red-600", i.status === "skipped" && "text-slate-400")}>
                      {i.status === "ok" ? "Ok" : i.status === "failed" ? "Erro" : "Pulado"}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <p className="font-medium">{i.label ?? i.key}</p>
                    {i.label && <p className="font-mono text-xs text-slate-400">{i.key}</p>}
                  </td>
                  <td className="px-3 py-2 text-xs">
                    {i.detail && <p className="text-slate-600">{i.detail}</p>}
                    {i.error && <p className="text-red-600">{i.error}</p>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Errors({ runId }: { runId: string }) {
  const [groups, setGroups] = useState<ErrorGroup[] | null>(null);

  useEffect(() => {
    hubGet<{ items: ErrorGroup[] }>(`/api/runs/${encodeURIComponent(runId)}/errors`)
      .then((r) => setGroups(r.items))
      .catch((err) => toast.error("Erro ao carregar os erros", { description: (err as Error).message }));
  }, [runId]);

  if (!groups) return <div className="grid place-items-center py-12"><Spinner /></div>;
  if (groups.length === 0) return <EmptyState message="Nenhum erro nesta execução" />;
  return (
    <ul className="divide-y divide-slate-100">
      {groups.map((g, idx) => (
        <li key={idx} className="p-4">
          <div className="flex items-start justify-between gap-4">
            <p className="text-sm text-red-700">{g.message}</p>
            <span className="shrink-0 rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">{g.count}×</span>
          </div>
          <p className="mt-1 text-xs text-slate-500">
            {g.source === "item" ? "Em itens" : "Na execução"}
            {g.samples.some((s) => s.label || s.key) && <> · ex.: {g.samples.map((s) => s.label ?? s.key).filter(Boolean).join(", ")}</>}
          </p>
        </li>
      ))}
    </ul>
  );
}

