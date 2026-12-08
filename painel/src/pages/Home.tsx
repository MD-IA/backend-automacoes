import { ArrowUpRight, CalendarClock, FileHeart, ListChecks, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import AdminLayout from "../components/AdminLayout";
import { RunsTable } from "../components/RunBits";
import { Button, Card, CardHeader, Input } from "../components/ui";
import { hubGet, isActive, type Overview } from "../lib/hub";
import { supabase } from "../lib/supabase";

export default function Home() {
  const [stats, setStats] = useState({ automations: 0, scheduled: 0, prontuarios: 0 });
  const [contaId, setContaId] = useState("");

  useEffect(() => {
    (async () => {
      const [a, s, p] = await Promise.all([
        supabase.from("automations").select("id", { count: "exact", head: true }),
        supabase.from("automations").select("id", { count: "exact", head: true }).eq("is_scheduled", true).eq("schedule_enabled", true),
        supabase.from("prontuarios").select("id", { count: "exact", head: true }),
      ]);
      setStats({ automations: a.count ?? 0, scheduled: s.count ?? 0, prontuarios: p.count ?? 0 });
    })();
  }, []);

  const cards = [
    { label: "Automações", value: stats.automations, icon: Zap, to: "/admin/automacoes", tone: "bg-brand-50 text-brand-600" },
    { label: "Agendadas e ativas", value: stats.scheduled, icon: CalendarClock, to: "/admin/automacoes", tone: "bg-emerald-50 text-emerald-600" },
    { label: "Prontuários", value: stats.prontuarios, icon: FileHeart, to: "/admin/prontuarios", tone: "bg-sky-50 text-sky-600" },
  ];

  return (
    <AdminLayout title="Visão geral" subtitle="Gerencie e configure automações para seu CRM">
      <div className="grid gap-4 sm:grid-cols-3">
        {cards.map(({ label, value, icon: Icon, to, tone }) => (
          <Link key={label} to={to}>
            <Card className="group p-5 transition-all hover:-translate-y-0.5 hover:border-brand-200 hover:shadow-lg">
              <div className="flex items-center justify-between">
                <span className={`grid h-10 w-10 place-items-center rounded-xl ${tone}`}>
                  <Icon className="h-5 w-5" />
                </span>
                <ArrowUpRight className="h-4 w-4 text-slate-300 transition group-hover:text-brand-600" />
              </div>
              <p className="mt-4 text-3xl font-bold tracking-tight">{value}</p>
              <p className="mt-0.5 text-sm text-slate-500">{label}</p>
            </Card>
          </Link>
        ))}
      </div>

      <HubResumo />

      <div className="mt-6 grid gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-50 text-brand-600">
              <ListChecks className="h-5 w-5" />
            </span>
            <div>
              <h2 className="font-semibold">Abrir configuração de uma conta</h2>
              <p className="text-sm text-slate-500">Informe o ID da conta CRM para configurar as automações dela.</p>
            </div>
          </div>
          <form
            className="mt-4 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (contaId.trim()) window.location.assign(`/automacoes/${encodeURIComponent(contaId.trim())}`);
            }}
          >
            <Input value={contaId} onChange={(e) => setContaId(e.target.value)} placeholder="ID da conta (ex: 123)" className="flex-1" />
            <Button type="submit">Abrir</Button>
          </form>
        </Card>

        <Card className="p-5">
          <h2 className="font-semibold">Como funciona</h2>
          <ol className="mt-4 space-y-4 text-sm text-slate-600">
            {[
              <><b className="text-slate-900">Crie automações</b> no painel admin, com webhooks genéricos ou por prontuário.</>,
              <><b className="text-slate-900">Configure por conta</b> em <code className="rounded-md bg-slate-100 px-1.5 py-0.5 text-xs">/automacoes/[contaId]</code>: prontuário, tokens e variáveis.</>,
              <><b className="text-slate-900">Execute ou agende</b> — manualmente na tela da conta ou automaticamente nos horários definidos.</>,
            ].map((text, i) => (
              <li key={i} className="flex gap-3">
                <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-brand-50 text-xs font-semibold text-brand-700">{i + 1}</span>
                <span className="pt-0.5">{text}</span>
              </li>
            ))}
          </ol>
        </Card>
      </div>
    </AdminLayout>
  );
}

/** Resumo das execuções no hub: últimas 24 h, o que está rodando e o que precisa de atenção. */
function HubResumo() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      hubGet<Overview>("/api/overview")
        .then((d) => alive && (setData(d), setError(null)))
        .catch((err) => alive && setError((err as Error).message));
    load();
    const t = setInterval(load, 15000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (error) {
    return (
      <Card className="mt-6 p-5">
        <p className="text-sm text-red-600">Hub de automações: {error}</p>
      </Card>
    );
  }
  if (!data) return null;

  const t = data.totals["24h"];
  const tiles = [
    { label: "Sucesso (24 h)", value: t.ok ?? 0, tone: "text-emerald-600", to: "/execucoes?status=ok" },
    { label: "Parciais (24 h)", value: t.partial ?? 0, tone: "text-amber-600", to: "/execucoes?status=partial" },
    { label: "Falhas (24 h)", value: (t.failed ?? 0) + (t.interrupted ?? 0), tone: "text-red-600", to: "/execucoes?status=failed,interrupted" },
    { label: "Em andamento", value: data.running.filter((r) => isActive(r.status)).length, tone: "text-sky-600", to: "/execucoes?status=running,queued" },
  ];

  return (
    <>
      <div className="mt-6 grid gap-4 sm:grid-cols-4">
        {tiles.map((x) => (
          <Link key={x.label} to={x.to}>
            <Card className="p-5 transition-all hover:-translate-y-0.5 hover:border-brand-200 hover:shadow-lg">
              <p className={`text-3xl font-bold tracking-tight ${x.tone}`}>{x.value}</p>
              <p className="mt-0.5 text-sm text-slate-500">{x.label}</p>
            </Card>
          </Link>
        ))}
      </div>
      {(data.running.length > 0 || data.attention.length > 0) && (
        <Card className="mt-6">
          <CardHeader
            title={data.attention.length ? "Precisa de atenção" : "Em andamento"}
            description={data.attention.length ? "Falhas e execuções parciais das últimas 24 h" : "Execuções rodando agora no hub"}
            action={<Link to="/execucoes" className="text-sm font-medium text-brand-600 hover:underline">Ver todas</Link>}
          />
          <RunsTable runs={[...data.running, ...data.attention]} />
        </Card>
      )}
    </>
  );
}
