import { ChevronDown, ChevronUp, Play, Save } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { toast } from "sonner";
import { RunsTable } from "../components/RunBits";
import { Badge, Button, Card, CardHeader, Input, Label, Logo, Select, Spinner, Switch } from "../components/ui";
import { supabase } from "../lib/supabase";
import { hubGet, isActive, type RunSummary } from "../lib/hub";
import type { Automation, Prontuario, UserConfig } from "../lib/types";

export default function ContaAutomacoes() {
  const { contaId: rawId } = useParams();
  const contaId = rawId?.replace(/^:/, "");

  const [automations, setAutomations] = useState<Automation[]>([]);
  const [prontuarios, setProntuarios] = useState<Prontuario[]>([]);
  const [config, setConfig] = useState<UserConfig | null>(null);
  const [prontuarioType, setProntuarioType] = useState("");
  const [apiToken, setApiToken] = useState("");
  const [crmToken, setCrmToken] = useState("");
  const [amplimedId, setAmplimedId] = useState("");
  const [active, setActive] = useState<Set<string>>(new Set());
  const [variables, setVariables] = useState<Record<string, Record<string, string>>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!contaId) return;
    setLoading(true);
    try {
      const [a, p, c] = await Promise.all([
        supabase.from("automations").select("*").order("display_order", { ascending: true }),
        supabase.from("prontuarios").select("*").eq("is_visible", true).order("display_order", { ascending: true }),
        supabase.from("user_configs").select("*").eq("conta_id", contaId).maybeSingle(),
      ]);
      if (a.error) throw a.error;
      if (p.error) throw p.error;
      if (c.error && c.error.code !== "PGRST116") throw c.error;
      setAutomations((a.data as Automation[]) ?? []);
      setProntuarios((p.data as Prontuario[]) ?? []);
      if (c.data) {
        const cfg = c.data as UserConfig;
        setConfig(cfg);
        setProntuarioType(cfg.prontuario_type ?? "");
        setApiToken(cfg.api_token ?? "");
        setCrmToken(cfg.crm_api_token ?? "");
        setAmplimedId(cfg.amplimed_identifier ?? "");
        setActive(new Set((cfg.active_automations ?? []).filter((x): x is string => typeof x === "string")));
        setVariables(cfg.automation_variables ?? {});
      }
    } catch (err) {
      toast.error("Erro ao carregar dados", { description: (err as Error).message });
    } finally {
      setLoading(false);
    }
  }, [contaId]);

  useEffect(() => {
    if (!contaId) toast.error("ID da conta não fornecido");
    else load();
  }, [contaId, load]);

  const baseConfig = useMemo(
    () => ({
      user_id: null,
      conta_id: contaId,
      prontuario_type: prontuarioType || null,
      api_token: apiToken || null,
      crm_api_token: crmToken || null,
      amplimed_identifier: (prontuarioType === "amplimed" && amplimedId) || null,
      active_automations: Array.from(active),
      automation_variables: variables,
    }),
    [contaId, prontuarioType, apiToken, crmToken, amplimedId, active, variables],
  );

  const saveConfig = async () => {
    if (!contaId) return;
    setSaving(true);
    try {
      const { error } = config
        ? await supabase.from("user_configs").update(baseConfig).eq("conta_id", contaId)
        : await supabase.from("user_configs").insert([baseConfig]);
      if (error) throw error;
      toast.success("Configurações salvas com sucesso!");
      load();
    } catch (err) {
      toast.error("Erro ao salvar configurações", { description: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (id: string) => {
    if (!contaId) return;
    const previous = active;
    const next = new Set(active);
    next.has(id) ? next.delete(id) : next.add(id);
    setActive(next);
    try {
      const { error } = config
        ? await supabase.from("user_configs").update({ active_automations: Array.from(next) }).eq("conta_id", contaId)
        : await supabase.from("user_configs").insert([{ ...baseConfig, active_automations: Array.from(next) }]);
      if (error) throw error;
      if (!config) load();
      toast.success(next.has(id) ? "Automação ativada" : "Automação desativada");
    } catch (err) {
      setActive(previous);
      toast.error("Erro ao salvar", { description: (err as Error).message });
    }
  };

  const resolveWebhook = (a: Automation) => {
    if (prontuarioType === "feegow" && a.webhook_feegow) return a.webhook_feegow;
    if (prontuarioType === "medx" && a.webhook_medx) return a.webhook_medx;
    if (prontuarioType && a.custom_webhooks) {
      const hit = a.custom_webhooks.find((w) => w.name.toLowerCase() === prontuarioType.toLowerCase());
      if (hit) return hit.url;
    }
    return a.webhook_generic;
  };

  const execute = async (a: Automation) => {
    if (!contaId) return;
    const missing = (a.variables ?? []).filter((v) => !variables[a.id]?.[v.name]);
    if (missing.length) {
      toast.error("Variáveis não preenchidas", { description: `Preencha: ${missing.map((v) => v.label).join(", ")}` });
      setExpanded((prev) => new Set(prev).add(a.id));
      return;
    }
    const url = resolveWebhook(a);
    if (!url) return toast.error("Nenhum webhook disponível para esta automação");

    setRunning(a.id);
    try {
      const { data, error } = await supabase.functions.invoke("execute-webhook", {
        body: {
          webhook_url: url,
          conta_id: contaId,
          automation_id: a.id,
          webhook_method: a.webhook_method,
          ...(apiToken && { api_token: apiToken }),
          ...(crmToken && { crm_api_token: crmToken }),
          ...(prontuarioType && { prontuario_type: prontuarioType }),
          ...(variables[a.id] && { variables: variables[a.id] }),
        },
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Falha ao executar webhook");
      toast.success("Automação executada com sucesso!");
    } catch (err) {
      toast.error("Erro ao executar automação", { description: (err as Error).message });
    } finally {
      setRunning(null);
    }
  };

  const setVar = (autoId: string, name: string, value: string) =>
    setVariables((prev) => ({ ...prev, [autoId]: { ...prev[autoId], [name]: value } }));

  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  if (loading) {
    return <div className="grid min-h-screen place-items-center"><Spinner /></div>;
  }

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 border-b border-slate-200/70 bg-white/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-2.5 px-4 font-semibold tracking-tight">
          <Logo />
          Painel de Automações
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-10">
        <div className="mb-8">
          <h1 className="text-3xl font-bold tracking-tight">Automações da conta</h1>
          <p className="mt-1 text-sm text-slate-500">Conta ID: <span className="font-mono">{contaId}</span></p>
        </div>

        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="h-fit lg:col-span-1">
            <CardHeader title="Configurações" description="Prontuário e tokens de API" />
            <div className="space-y-5 p-5">
              <div>
                <Label htmlFor="prontuario">Tipo de prontuário</Label>
                <Select id="prontuario" value={prontuarioType} onChange={(e) => setProntuarioType(e.target.value)}>
                  <option value="">Selecione o prontuário</option>
                  {prontuarios.map((p) => <option key={p.id} value={p.name.toLowerCase()}>{p.name}</option>)}
                </Select>
              </div>
              {prontuarioType && (
                <div>
                  <Label htmlFor="api_token">Token da API do prontuário</Label>
                  <Input id="api_token" type="password" value={apiToken} onChange={(e) => setApiToken(e.target.value)} placeholder="Cole o token (em branco mantém o já salvo)" />
                </div>
              )}
              {prontuarioType === "amplimed" && (
                <div>
                  <Label htmlFor="amplimed">Identifier da integração (Amplimed)</Label>
                  <Input id="amplimed" value={amplimedId} onChange={(e) => setAmplimedId(e.target.value)} placeholder="Identifier fornecido pela Amplimed" />
                </div>
              )}
              <div>
                <Label htmlFor="crm_token">Token da API do CRM (InfiniteCRM)</Label>
                <Input id="crm_token" type="password" value={crmToken} onChange={(e) => setCrmToken(e.target.value)} placeholder="Cole o token (em branco mantém o já salvo)" />
              </div>
              <Button className="w-full" onClick={saveConfig} disabled={saving}>
                <Save className="h-4 w-4" /> {saving ? "Salvando..." : "Salvar configurações"}
              </Button>
            </div>
          </Card>

          <Card className="lg:col-span-2">
            <CardHeader title="Automações disponíveis" description="Ative as que deseja utilizar e execute quando precisar" />
            {automations.length === 0 ? (
              <p className="py-12 text-center text-sm text-slate-500">Nenhuma automação disponível</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/60 text-left text-xs font-semibold uppercase tracking-wider text-slate-500">
                      <th className="px-5 py-3">Nome</th>
                      <th className="w-20 px-3 py-3 text-center">Ativa</th>
                      <th className="w-36 px-3 py-3 text-center">Ação</th>
                    </tr>
                  </thead>
                  <tbody>
                    {automations.map((a) => {
                      const isActive = active.has(a.id);
                      const hasVars = !!a.variables?.length;
                      const url = resolveWebhook(a);
                      return (
                        <Fragment key={a.id}>
                          <tr className="border-b border-slate-100 transition-colors hover:bg-slate-50/60">
                            <td className="px-5 py-4">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium">{a.name}</span>
                                {hasVars && (
                                  isActive ? (
                                    <button onClick={() => toggleExpanded(a.id)} className="flex items-center gap-0.5 text-xs text-brand-600 hover:underline">
                                      {a.variables!.length} variáveis {expanded.has(a.id) ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                    </button>
                                  ) : (
                                    <Badge>{a.variables!.length} variáveis</Badge>
                                  )
                                )}
                              </div>
                              {a.description && <p className="mt-0.5 text-slate-500">{a.description}</p>}
                            </td>
                            <td className="px-3 py-4"><div className="flex justify-center"><Switch checked={isActive} onChange={() => toggleActive(a.id)} /></div></td>
                            <td className="px-3 py-4">
                              <div className="flex flex-col items-center gap-1">
                                <Button size="sm" variant="secondary" disabled={!isActive || !url || running === a.id} onClick={() => execute(a)}>
                                  <Play className="h-3 w-3" /> {running === a.id ? "Executando..." : "Executar"}
                                </Button>
                                {!url && isActive && <span className="text-xs text-slate-500">Apenas automática</span>}
                              </div>
                            </td>
                          </tr>
                          {isActive && expanded.has(a.id) && hasVars && (
                            <tr className="border-b border-slate-100">
                              <td colSpan={3} className="bg-slate-50 px-5 py-4">
                                <p className="mb-3 text-sm font-medium">Variáveis da automação</p>
                                <div className="grid gap-3 md:grid-cols-2">
                                  {a.variables!.map((v) => (
                                    <div key={v.name}>
                                      <Label htmlFor={`${a.id}-${v.name}`}>{v.label}</Label>
                                      <Input
                                        id={`${a.id}-${v.name}`}
                                        type={v.type}
                                        value={variables[a.id]?.[v.name] ?? ""}
                                        onChange={(e) => setVar(a.id, v.name, e.target.value)}
                                        placeholder={`Digite ${v.label.toLowerCase()}`}
                                      />
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        <ExecucoesDaConta contaId={contaId!} refreshKey={running} />
      </main>
    </div>
  );
}

/** Últimas execuções desta conta no hub. Só aparece para quem está logado no painel. */
function ExecucoesDaConta({ contaId, refreshKey }: { contaId: string; refreshKey: string | null }) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [logged, setLogged] = useState(false);

  const load = useCallback(async () => {
    const { data } = await supabase.auth.getSession();
    if (!data.session) return setLogged(false);
    setLogged(true);
    try {
      const r = await hubGet<{ items: RunSummary[] }>("/api/runs", { scope: contaId, limit: 10 });
      setRuns(r.items);
    } catch {
      setRuns(null);
    }
  }, [contaId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const anyActive = !!runs?.some((r) => isActive(r.status));
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [anyActive, load]);

  if (!logged || !runs) return null;
  return (
    <Card className="mt-6">
      <CardHeader
        title="Últimas execuções desta conta"
        description="O que o hub executou para esta conta, pelo agendamento ou pelo botão Executar"
        action={<Link to={`/execucoes?scope=${encodeURIComponent(contaId)}`} className="text-sm font-medium text-brand-600 hover:underline">Ver todas</Link>}
      />
      {runs.length === 0 ? <p className="py-10 text-center text-sm text-slate-500">Nenhuma execução ainda</p> : <RunsTable runs={runs} showConta={false} />}
    </Card>
  );
}
