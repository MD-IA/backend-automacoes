import clsx from "clsx";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import AdminLayout from "../components/AdminLayout";
import { StatusBadge } from "../components/RunBits";
import { Button, Card, EmptyState, Input, Select, Spinner } from "../components/ui";
import { fmtDate, hubGet, type HubAutomation, type RunEvent, type RunItem, type SearchHit } from "../lib/hub";

type Where = "items" | "events";
const DAY = 86_400_000;

export default function Busca() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const where = (params.get("in") as Where) || "items";
  const automation = params.get("automation") ?? "";
  const days = params.get("days") ?? "30";

  const [text, setText] = useState(q);
  const [automations, setAutomations] = useState<HubAutomation[]>([]);
  const [items, setItems] = useState<SearchHit<RunItem>[]>([]);
  const [events, setEvents] = useState<SearchHit<RunEvent>[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    hubGet<{ items: HubAutomation[] }>("/api/automations").then((r) => setAutomations(r.items)).catch(() => undefined);
  }, []);

  useEffect(() => setText(q), [q]);

  useEffect(() => {
    if (q.length < 2) {
      setItems([]);
      setEvents([]);
      return;
    }
    setLoading(true);
    setError(null);
    const since = days ? Date.now() - Number(days) * DAY : undefined;
    hubGet<{ items: SearchHit<RunItem>[] | SearchHit<RunEvent>[] }>("/api/search", { q, in: where, automation, since, limit: 200 })
      .then((r) => (where === "items" ? setItems(r.items as SearchHit<RunItem>[]) : setEvents(r.items as SearchHit<RunEvent>[])))
      .catch((err) => setError((err as Error).message))
      .finally(() => setLoading(false));
  }, [q, where, automation, days]);

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
    setParams(next);
  };

  const results = where === "items" ? items : events;

  return (
    <AdminLayout title="Busca nos logs" subtitle="Encontre um paciente, telefone, ID ou mensagem de erro em todas as execuções">
      <Card className="mb-6 p-5">
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); set({ q: text.trim() }); }}>
          <div className="min-w-[16rem] flex-1"><Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Ex.: Maria Silva, 11999998888, timeout…" autoFocus /></div>
          <div className="w-44 shrink-0"><Select value={automation} onChange={(e) => set({ automation: e.target.value })}>
            <option value="">Todas as automações</option>
            {automations.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </Select></div>
          <div className="w-36 shrink-0"><Select value={days} onChange={(e) => set({ days: e.target.value })}>
            <option value="1">Últimas 24 h</option>
            <option value="7">Últimos 7 dias</option>
            <option value="30">Últimos 30 dias</option>
            <option value="">Tudo</option>
          </Select></div>
          <Button type="submit"><Search className="h-4 w-4" /> Buscar</Button>
        </form>
        <div className="mt-4 flex gap-1">
          {([
            ["items", "Itens processados"],
            ["events", "Linha do tempo"],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              onClick={() => set({ in: k === "items" ? "" : k })}
              className={clsx("rounded-lg px-3 py-1.5 text-sm font-medium transition", where === k ? "bg-brand-50 text-brand-700" : "text-slate-500 hover:text-slate-900")}
            >
              {label}
            </button>
          ))}
        </div>
      </Card>

      <Card>
        {q.length < 2 ? (
          <EmptyState message="Digite ao menos 2 caracteres para buscar" />
        ) : loading ? (
          <div className="grid place-items-center py-16"><Spinner /></div>
        ) : error ? (
          <p className="px-6 py-12 text-center text-sm text-red-600">{error}</p>
        ) : results.length === 0 ? (
          <EmptyState message={`Nada encontrado para "${q}"`} />
        ) : (
          <ul className="divide-y divide-slate-100">
            {where === "items"
              ? items.map((i) => (
                  <Hit key={`i${i.id}`} hit={i} automations={automations}>
                    <p className="font-medium">{i.label ?? i.key}</p>
                    <p className="text-xs text-slate-500">
                      <span className={clsx(i.status === "failed" && "text-red-600", i.status === "ok" && "text-emerald-700")}>{i.status === "ok" ? "Ok" : i.status === "failed" ? "Erro" : "Pulado"}</span>
                      {i.label && <span className="font-mono"> · {i.key}</span>}
                      {i.detail && <> · {i.detail}</>}
                    </p>
                    {i.error && <p className="text-xs text-red-600">{i.error}</p>}
                  </Hit>
                ))
              : events.map((e) => (
                  <Hit key={`e${e.id}`} hit={e} automations={automations}>
                    <p className={clsx("font-mono text-xs", e.level === "error" ? "text-red-700" : e.level === "warn" ? "text-amber-700" : "text-slate-700")}>
                      <span className="uppercase">{e.level}</span> {e.step && <span className="text-slate-400">[{e.step}] </span>}
                      {e.message}
                    </p>
                  </Hit>
                ))}
          </ul>
        )}
      </Card>
    </AdminLayout>
  );
}

function Hit({ hit, automations, children }: { hit: SearchHit<{ runId: string; ts: number }>; automations: HubAutomation[]; children: React.ReactNode }) {
  const name = automations.find((a) => a.id === hit.automationId)?.name ?? hit.automationId;
  return (
    <li>
      <Link to={`/execucoes/${hit.runId}`} className="flex items-start gap-4 px-5 py-3 transition-colors hover:bg-slate-50/60">
        <div className="min-w-0 flex-1">{children}</div>
        <div className="shrink-0 text-right text-xs text-slate-500">
          <p className="font-medium text-slate-700">{name}</p>
          {hit.scope && <p>Conta <span className="font-mono">{hit.scope}</span></p>}
          <p>{fmtDate(hit.ts)}</p>
          {hit.runStatus && <div className="mt-1"><StatusBadge status={hit.runStatus} /></div>}
        </div>
      </Link>
    </li>
  );
}
