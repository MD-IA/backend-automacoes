import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import AdminLayout from "../components/AdminLayout";
import { RunsTable } from "../components/RunBits";
import { Button, Card, EmptyState, Input, Label, Select, Spinner } from "../components/ui";
import { STATUS_LABEL, TRIGGER_LABEL, hubGet, isActive, type HubAutomation, type RunStatus, type RunSummary, type TriggerType } from "../lib/hub";

const PAGE = 50;

export default function Execucoes() {
  const [params, setParams] = useSearchParams();
  const automation = params.get("automation") ?? "";
  const status = params.get("status") ?? "";
  const scope = params.get("scope") ?? "";
  const trigger = params.get("trigger") ?? "";
  const hideIgnored = params.get("hideIgnored") !== "0";
  const offset = Number(params.get("offset") ?? 0) || 0;

  const [automations, setAutomations] = useState<HubAutomation[]>([]);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scopeInput, setScopeInput] = useState(scope);

  useEffect(() => setScopeInput(scope), [scope]);

  useEffect(() => {
    hubGet<{ items: HubAutomation[] }>("/api/automations").then((r) => setAutomations(r.items)).catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await hubGet<{ items: RunSummary[]; total: number }>("/api/runs", {
        automation,
        status,
        scope,
        trigger,
        hideIgnored: hideIgnored ? 1 : undefined,
        limit: PAGE,
        offset,
      });
      setRuns(r.items);
      setTotal(r.total);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [automation, status, scope, trigger, hideIgnored, offset]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  // Enquanto houver execução em andamento na página, atualiza sozinho.
  const anyActive = runs.some((r) => isActive(r.status));
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [anyActive, load]);

  const set = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) v ? next.set(k, v) : next.delete(k);
    if (!("offset" in patch)) next.delete("offset");
    setParams(next);
  };

  return (
    <AdminLayout
      title="Execuções"
      subtitle="Tudo o que o hub executou: pelo agendamento do Supabase, pelo botão Executar ou por webhook"
      actions={
        <Button variant="outline" onClick={() => { setLoading(true); load(); }}>
          <RefreshCw className="h-4 w-4" /> Atualizar
        </Button>
      }
    >
      <Card className="mb-6 p-5">
        <div className="grid gap-4 md:grid-cols-5">
          <div>
            <Label htmlFor="f-auto">Automação</Label>
            <Select id="f-auto" value={automation} onChange={(e) => set({ automation: e.target.value })}>
              <option value="">Todas</option>
              {automations.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          </div>
          <div>
            <Label htmlFor="f-status">Status</Label>
            <Select id="f-status" value={status} onChange={(e) => set({ status: e.target.value })}>
              <option value="">Todos</option>
              <option value="failed,interrupted">Com falha</option>
              <option value="running,queued">Em andamento</option>
              {(Object.keys(STATUS_LABEL) as RunStatus[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
            </Select>
          </div>
          <div>
            <Label htmlFor="f-trigger">Gatilho</Label>
            <Select id="f-trigger" value={trigger} onChange={(e) => set({ trigger: e.target.value })}>
              <option value="">Todos</option>
              {(Object.keys(TRIGGER_LABEL) as TriggerType[]).map((t) => <option key={t} value={t}>{TRIGGER_LABEL[t]}</option>)}
            </Select>
          </div>
          <form onSubmit={(e) => { e.preventDefault(); set({ scope: scopeInput.trim() }); }}>
            <Label htmlFor="f-scope">Conta (ID)</Label>
            <Input id="f-scope" value={scopeInput} onChange={(e) => setScopeInput(e.target.value)} onBlur={() => scopeInput.trim() !== scope && set({ scope: scopeInput.trim() })} placeholder="Todas" />
          </form>
          <label className="flex items-end gap-2 pb-2.5 text-sm text-slate-600">
            <input type="checkbox" className="h-4 w-4 rounded border-slate-300 accent-brand-600" checked={hideIgnored} onChange={(e) => set({ hideIgnored: e.target.checked ? "" : "0" })} />
            Esconder ignoradas
          </label>
        </div>
      </Card>

      <Card>
        {loading && runs.length === 0 ? (
          <div className="grid place-items-center py-16"><Spinner /></div>
        ) : error ? (
          <p className="px-6 py-12 text-center text-sm text-red-600">{error}</p>
        ) : runs.length === 0 ? (
          <EmptyState message="Nenhuma execução encontrada com esses filtros" />
        ) : (
          <>
            <RunsTable runs={runs} />
            <div className="flex items-center justify-between px-5 py-3 text-sm text-slate-500">
              <span>{offset + 1}–{offset + runs.length} de {total}</span>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => set({ offset: String(Math.max(0, offset - PAGE)) })}>Anterior</Button>
                <Button size="sm" variant="outline" disabled={offset + PAGE >= total} onClick={() => set({ offset: String(offset + PAGE) })}>Próxima</Button>
              </div>
            </div>
          </>
        )}
      </Card>
    </AdminLayout>
  );
}
