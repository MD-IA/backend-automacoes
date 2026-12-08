import { Link } from "react-router-dom";
import { STATUS_LABEL, TRIGGER_LABEL, fmtAgo, fmtDuration, isActive, type RunStatus, type RunSummary, type TriggerType } from "../lib/hub";
import { Badge } from "./ui";

const TONE: Record<RunStatus, "slate" | "green" | "yellow" | "brand" | "red" | "sky"> = {
  queued: "sky",
  running: "sky",
  ok: "green",
  partial: "yellow",
  ignored: "slate",
  failed: "red",
  cancelled: "slate",
  interrupted: "red",
};

export function StatusBadge({ status }: { status: RunStatus }) {
  return (
    <Badge tone={TONE[status]}>
      {isActive(status) && <span className="mr-1.5 h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      {STATUS_LABEL[status]}
    </Badge>
  );
}

export function TriggerLabel({ trigger }: { trigger: TriggerType }) {
  return <span className="text-xs text-slate-500">{TRIGGER_LABEL[trigger]}</span>;
}

export function ProgressBar({ done, total }: { done: number; total?: number }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null;
  return (
    <div className="w-full">
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
        <div className={pct === null ? "h-full w-1/3 animate-pulse bg-brand-500" : "h-full bg-brand-500 transition-all"} style={pct === null ? undefined : { width: `${pct}%` }} />
      </div>
      <p className="mt-1 text-xs text-slate-500">{total ? `${done} de ${total} (${pct}%)` : `${done} processados`}</p>
    </div>
  );
}

/** Tabela compacta de execuções, usada na lista, na visão geral e na tela da conta. */
export function RunsTable({ runs, showConta = true, showAutomation = true }: { runs: RunSummary[]; showConta?: boolean; showAutomation?: boolean }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-slate-100 bg-slate-50/60 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
            <th className="px-5 py-3">Status</th>
            {showAutomation && <th className="px-3 py-3">Automação</th>}
            {showConta && <th className="px-3 py-3">Conta</th>}
            <th className="px-3 py-3">Gatilho</th>
            <th className="px-3 py-3">Itens</th>
            <th className="px-3 py-3">Duração</th>
            <th className="px-3 py-3">Quando</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id} className="border-b border-slate-100 transition-colors hover:bg-slate-50/60">
              <td className="px-5 py-3">
                <Link to={`/execucoes/${r.id}`} className="block">
                  <StatusBadge status={r.status} />
                </Link>
              </td>
              {showAutomation && (
                <td className="px-3 py-3">
                  <Link to={`/execucoes/${r.id}`} className="font-medium text-slate-900 hover:text-brand-700">
                    {r.automationName}
                  </Link>
                  {r.error && <p className="mt-0.5 max-w-md truncate text-xs text-red-600" title={r.error}>{r.error}</p>}
                </td>
              )}
              {showConta && (
                <td className="px-3 py-3 font-mono text-xs">
                  {r.scope ? <Link to={`/execucoes?scope=${encodeURIComponent(r.scope)}`} className="hover:text-brand-700">{r.scope}</Link> : "—"}
                </td>
              )}
              <td className="px-3 py-3"><TriggerLabel trigger={r.trigger} /></td>
              <td className="whitespace-nowrap px-3 py-3 text-xs">
                <span className="text-emerald-700">{r.itemsOk}</span>
                {r.itemsFailed > 0 && <span className="text-red-600"> · {r.itemsFailed} erro{r.itemsFailed > 1 ? "s" : ""}</span>}
                {r.itemsSkipped > 0 && <span className="text-slate-400"> · {r.itemsSkipped} pulados</span>}
              </td>
              <td className="whitespace-nowrap px-3 py-3 text-xs text-slate-500">{isActive(r.status) ? "…" : fmtDuration(r.durationMs)}</td>
              <td className="whitespace-nowrap px-3 py-3 text-xs text-slate-500" title={new Date(r.createdAt).toLocaleString("pt-BR")}>{fmtAgo(r.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
