import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import clsx from "clsx";
import { ChevronDown, ChevronUp, Clock, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import AdminLayout from "../components/AdminLayout";
import SortableItem from "../components/SortableRow";
import { Badge, Button, Card, ConfirmModal, EmptyState, Input, Label, Modal, Select, Spinner, Switch } from "../components/ui";
import { supabase } from "../lib/supabase";
import { WEEK_DAYS, type Automation, type AutomationVariable, type CustomWebhook } from "../lib/types";

interface FormState {
  name: string;
  description: string;
  display_order: number;
  webhook_generic: string;
  webhook_feegow: string;
  webhook_medx: string;
  webhook_method: "GET" | "POST" | "PUT";
  is_scheduled: boolean;
  schedule_days: number[];
  schedule_times: string[];
  schedule_enabled: boolean;
}

const emptyForm = (order = 1): FormState => ({
  name: "",
  description: "",
  display_order: order,
  webhook_generic: "",
  webhook_feegow: "",
  webhook_medx: "",
  webhook_method: "GET",
  is_scheduled: false,
  schedule_days: [],
  schedule_times: [""],
  schedule_enabled: true,
});

const asTimes = (t: Automation["schedule_time"]) => (Array.isArray(t) ? t : t ? [t] : []);

export default function AdminAutomacoes() {
  const [items, setItems] = useState<Automation[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [variables, setVariables] = useState<AutomationVariable[]>([]);
  const [customWebhooks, setCustomWebhooks] = useState<CustomWebhook[]>([]);
  const [newVar, setNewVar] = useState({ name: "", label: "", type: "text" });
  const [newHook, setNewHook] = useState({ name: "", url: "" });
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const nextOrder = () => (items.length ? Math.max(...items.map((i) => i.display_order || 0)) + 1 : 1);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.from("automations").select("*").order("display_order", { ascending: true });
    if (error) toast.error("Erro ao carregar automações", { description: error.message });
    setItems((data as Automation[]) ?? []);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((a) => a.name.toLowerCase().includes(q) || a.description?.toLowerCase().includes(q));
  }, [items, search]);

  const reset = () => {
    setEditingId(null);
    setForm(emptyForm(nextOrder()));
    setVariables([]);
    setCustomWebhooks([]);
    setNewVar({ name: "", label: "", type: "text" });
    setNewHook({ name: "", url: "" });
  };

  const openNew = () => {
    reset();
    setOpen(true);
  };

  const openEdit = (a: Automation) => {
    const times = asTimes(a.schedule_time);
    setEditingId(a.id);
    setForm({
      name: a.name,
      description: a.description ?? "",
      display_order: a.display_order ?? 1,
      webhook_generic: a.webhook_generic ?? "",
      webhook_feegow: a.webhook_feegow ?? "",
      webhook_medx: a.webhook_medx ?? "",
      webhook_method: a.webhook_method,
      is_scheduled: a.is_scheduled ?? false,
      schedule_days: a.schedule_days ?? [],
      schedule_times: times.length ? times : [""],
      schedule_enabled: a.schedule_enabled ?? true,
    });
    setVariables(a.variables ?? []);
    setCustomWebhooks(a.custom_webhooks ?? []);
    setOpen(true);
  };

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!form.webhook_generic && !form.webhook_feegow && !form.webhook_medx && customWebhooks.length === 0) {
      return toast.error("Preencha pelo menos um webhook (Genérico, Feegow, MedX ou Customizado)");
    }
    const times = form.schedule_times.filter((t) => t.trim() !== "");
    if (form.is_scheduled && times.length === 0) return toast.error("Adicione pelo menos um horário de execução");
    if (form.is_scheduled && form.schedule_days.length === 0) return toast.error("Selecione pelo menos um dia da semana");

    const payload = {
      name: form.name,
      description: form.description || null,
      display_order: form.display_order,
      webhook_generic: form.webhook_generic || null,
      webhook_feegow: form.webhook_feegow || null,
      webhook_medx: form.webhook_medx || null,
      webhook_method: form.webhook_method,
      variables,
      custom_webhooks: customWebhooks,
      is_scheduled: form.is_scheduled,
      schedule_days: form.is_scheduled ? form.schedule_days : null,
      schedule_time: form.is_scheduled ? times : null,
      schedule_enabled: form.is_scheduled ? form.schedule_enabled : false,
    };
    const { error } = editingId
      ? await supabase.from("automations").update(payload).eq("id", editingId)
      : await supabase.from("automations").insert([payload]);
    if (error) return toast.error("Erro ao salvar automação", { description: error.message });
    toast.success(editingId ? "Automação atualizada" : "Automação criada");
    setOpen(false);
    reset();
    load();
  };

  const remove = async () => {
    if (!deleteId) return;
    const { error } = await supabase.from("automations").delete().eq("id", deleteId);
    setDeleteId(null);
    if (error) return toast.error("Erro ao excluir automação", { description: error.message });
    toast.success("Automação excluída");
    load();
  };

  const onDragEnd = async ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = arrayMove(items, items.findIndex((i) => i.id === active.id), items.findIndex((i) => i.id === over.id));
    setItems(next.map((a, idx) => ({ ...a, display_order: idx + 1 })));
    const results = await Promise.all(next.map((a, idx) => supabase.from("automations").update({ display_order: idx + 1 }).eq("id", a.id)));
    const failed = results.find((r) => r.error);
    if (failed?.error) toast.error("Erro ao atualizar ordem", { description: failed.error.message });
    else toast.success("Ordem atualizada");
    load();
  };

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const addVariable = () => {
    if (!newVar.name || !newVar.label) return toast.error("Preencha o nome e o label da variável");
    setVariables([...variables, newVar]);
    setNewVar({ name: "", label: "", type: "text" });
  };

  const addHook = () => {
    if (!newHook.name || !newHook.url) return toast.error("Preencha o nome e a URL do webhook");
    setCustomWebhooks([...customWebhooks, newHook]);
    setNewHook({ name: "", url: "" });
  };

  const closeModal = () => {
    setOpen(false);
    reset();
  };

  return (
    <AdminLayout
      title="Automações"
      subtitle="Gerencie as automações disponíveis no sistema"
      actions={<Button onClick={openNew}><Plus className="h-4 w-4" /> Nova automação</Button>}
    >
      <div className="relative mb-6 max-w-md">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <Input className="pl-9" placeholder="Pesquisar automações..." value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {loading ? (
        <div className="flex justify-center py-16"><Spinner /></div>
      ) : items.length === 0 ? (
        <Card><EmptyState message="Nenhuma automação cadastrada ainda" action={<Button onClick={openNew}>Criar primeira automação</Button>} /></Card>
      ) : filtered.length === 0 ? (
        <Card><EmptyState message={`Nenhuma automação encontrada para "${search}"`} /></Card>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={filtered.map((a) => a.id)} strategy={verticalListSortingStrategy}>
            <div className="grid gap-3">
              {!search && <p className="text-xs text-slate-500">Arraste pelo ícone para reordenar</p>}
              {filtered.map((a) => {
                const times = asTimes(a.schedule_time);
                const isOpen = expanded.has(a.id);
                const hooks = [
                  a.webhook_generic && ["Genérico", a.webhook_generic],
                  a.webhook_feegow && ["Feegow", a.webhook_feegow],
                  a.webhook_medx && ["MedX", a.webhook_medx],
                  ...(a.custom_webhooks ?? []).map((h) => [h.name, h.url]),
                ].filter(Boolean) as [string, string][];
                return (
                  <SortableItem key={a.id} id={a.id}>
                    {(handle) => (
                      <Card className="p-4">
                        <div className="flex items-start gap-3">
                          <div className="pt-0.5">{handle}</div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="font-semibold">{a.name}</h3>
                              <Badge tone="brand">#{a.display_order}</Badge>
                              <Badge>{a.webhook_method}</Badge>
                              {a.is_scheduled && (
                                <Badge tone={a.schedule_enabled ? "green" : "yellow"}>
                                  <Clock className="mr-1 h-3 w-3" />
                                  {a.schedule_enabled ? "Agendada" : "Agenda pausada"}
                                </Badge>
                              )}
                            </div>
                            {a.description && <p className="mt-1 text-sm text-slate-500">{a.description}</p>}

                            <button onClick={() => toggle(a.id)} className="mt-2 flex items-center gap-1 text-xs font-medium text-brand-600 hover:underline">
                              {isOpen ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                              {isOpen ? "Ocultar detalhes" : "Ver detalhes"}
                            </button>

                            {isOpen && (
                              <div className="mt-3 space-y-3 border-t border-slate-100 pt-3 text-sm">
                                <div>
                                  <p className="font-medium">Webhooks</p>
                                  <ul className="mt-1 space-y-1 text-slate-500">
                                    {hooks.map(([n, u]) => (
                                      <li key={n + u}><span className="font-medium text-slate-700">{n}:</span> <span className="break-all">{u}</span></li>
                                    ))}
                                  </ul>
                                </div>
                                {a.variables && a.variables.length > 0 && (
                                  <div>
                                    <p className="font-medium">Variáveis ({a.variables.length})</p>
                                    <div className="mt-1 flex flex-wrap gap-1.5">
                                      {a.variables.map((v) => <Badge key={v.name}>{v.label}</Badge>)}
                                    </div>
                                  </div>
                                )}
                                {a.is_scheduled && (
                                  <div>
                                    <p className="font-medium">Agendamento</p>
                                    <p className="mt-1 text-slate-500">
                                      {(a.schedule_days ?? []).map((d) => WEEK_DAYS[d]).join(", ")} · {times.join(", ")} (Brasília)
                                    </p>
                                    {a.last_execution && <p className="text-slate-500">Última execução: {new Date(a.last_execution).toLocaleString("pt-BR")}</p>}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                          <div className="flex gap-1">
                            <Button variant="ghost" size="icon" aria-label="Editar" onClick={() => openEdit(a)}><Pencil className="h-4 w-4" /></Button>
                            <Button variant="danger" size="icon" aria-label="Excluir" onClick={() => setDeleteId(a.id)}><Trash2 className="h-4 w-4" /></Button>
                          </div>
                        </div>
                      </Card>
                    )}
                  </SortableItem>
                );
              })}
            </div>
          </SortableContext>
        </DndContext>
      )}

      <Modal open={open} onClose={closeModal} wide title={editingId ? "Editar automação" : "Nova automação"} description="Preencha pelo menos um webhook">
        <form onSubmit={save} className="space-y-4">
          <div>
            <Label htmlFor="a-name">Nome da automação *</Label>
            <Input id="a-name" value={form.name} onChange={(e) => set("name", e.target.value)} placeholder="Ex: Enviar email de boas-vindas" required />
          </div>
          <div>
            <Label htmlFor="a-desc">Descrição *</Label>
            <Input id="a-desc" value={form.description} onChange={(e) => set("description", e.target.value)} placeholder="O que essa automação faz" required />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="a-order">Posição na lista *</Label>
              <Input id="a-order" type="number" min={1} value={form.display_order} onChange={(e) => set("display_order", parseInt(e.target.value) || 1)} required />
            </div>
            <div>
              <Label htmlFor="a-method">Método HTTP *</Label>
              <Select id="a-method" value={form.webhook_method} onChange={(e) => set("webhook_method", e.target.value as FormState["webhook_method"])}>
                <option>GET</option>
                <option>POST</option>
                <option>PUT</option>
              </Select>
            </div>
          </div>

          <div className="space-y-3">
            <div><Label htmlFor="w-generic">Webhook genérico</Label><Input id="w-generic" type="url" value={form.webhook_generic} onChange={(e) => set("webhook_generic", e.target.value)} placeholder="https://example.com/webhook" /></div>
            <div><Label htmlFor="w-feegow">Webhook Feegow</Label><Input id="w-feegow" type="url" value={form.webhook_feegow} onChange={(e) => set("webhook_feegow", e.target.value)} placeholder="https://example.com/webhook/feegow" /></div>
            <div><Label htmlFor="w-medx">Webhook MedX</Label><Input id="w-medx" type="url" value={form.webhook_medx} onChange={(e) => set("webhook_medx", e.target.value)} placeholder="https://example.com/webhook/medx" /></div>
          </div>

          <section className="space-y-3 border-t border-slate-100 pt-4">
            <div>
              <p className="text-sm font-semibold">Webhooks customizados</p>
              <p className="text-xs text-slate-500">O nome deve ser igual ao do prontuário (ex: Tasy)</p>
            </div>
            {customWebhooks.map((h, i) => (
              <div key={i} className="flex items-center gap-2 rounded-lg border border-slate-200 p-2">
                <div className="min-w-0 flex-1"><p className="text-sm font-medium">{h.name}</p><p className="break-all text-xs text-slate-500">{h.url}</p></div>
                <Button type="button" variant="danger" size="icon" onClick={() => setCustomWebhooks(customWebhooks.filter((_, x) => x !== i))}><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <div className="grid gap-2 sm:grid-cols-[1fr_2fr_auto]">
              <Input placeholder="Nome (ex: Tasy)" value={newHook.name} onChange={(e) => setNewHook({ ...newHook, name: e.target.value })} />
              <Input placeholder="URL do webhook" type="url" value={newHook.url} onChange={(e) => setNewHook({ ...newHook, url: e.target.value })} />
              <Button type="button" variant="outline" onClick={addHook}><Plus className="h-4 w-4" /> Adicionar</Button>
            </div>
          </section>

          <section className="space-y-3 border-t border-slate-100 pt-4">
            <div>
              <p className="text-sm font-semibold">Variáveis da automação</p>
              <p className="text-xs text-slate-500">Campos que o usuário preenche antes de executar</p>
            </div>
            {variables.map((v, i) => (
              <div key={i} className="flex items-center gap-2 rounded-lg border border-slate-200 p-2">
                <div className="flex-1"><p className="text-sm font-medium">{v.label}</p><p className="text-xs text-slate-500">Nome: {v.name} · Tipo: {v.type}</p></div>
                <Button type="button" variant="danger" size="icon" onClick={() => setVariables(variables.filter((_, x) => x !== i))}><Trash2 className="h-4 w-4" /></Button>
              </div>
            ))}
            <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto_auto]">
              <Input placeholder="Nome (ex: intervalo)" value={newVar.name} onChange={(e) => setNewVar({ ...newVar, name: e.target.value })} />
              <Input placeholder="Label (ex: Intervalo em dias)" value={newVar.label} onChange={(e) => setNewVar({ ...newVar, label: e.target.value })} />
              <Select value={newVar.type} onChange={(e) => setNewVar({ ...newVar, type: e.target.value })} className="sm:w-28">
                <option value="text">Texto</option>
                <option value="number">Número</option>
                <option value="date">Data</option>
              </Select>
              <Button type="button" variant="outline" onClick={addVariable}><Plus className="h-4 w-4" /> Adicionar</Button>
            </div>
          </section>

          <section className="space-y-4 border-t border-slate-100 pt-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-semibold">Agendamento automático</p>
                <p className="text-xs text-slate-500">Executa sozinha nos dias e horários escolhidos</p>
              </div>
              <Switch checked={form.is_scheduled} onChange={(v) => set("is_scheduled", v)} />
            </div>
            {form.is_scheduled && (
              <div className="space-y-4 border-l-2 border-brand-100 pl-4">
                <div>
                  <Label>Dias da semana *</Label>
                  <div className="flex flex-wrap gap-2">
                    {WEEK_DAYS.map((d, i) => {
                      const on = form.schedule_days.includes(i);
                      return (
                        <button
                          key={d}
                          type="button"
                          onClick={() => set("schedule_days", on ? form.schedule_days.filter((x) => x !== i) : [...form.schedule_days, i].sort())}
                          className={clsx("h-9 w-12 rounded-lg border text-sm font-medium transition-colors", on ? "border-brand-600 bg-brand-600 text-white" : "border-slate-300 hover:bg-slate-50")}
                        >
                          {d}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <Label>Horários de execução (Brasília) *</Label>
                  <div className="space-y-2">
                    {form.schedule_times.map((t, i) => (
                      <div key={i} className="flex gap-2">
                        <Input type="time" value={t} onChange={(e) => set("schedule_times", form.schedule_times.map((x, idx) => (idx === i ? e.target.value : x)))} />
                        {form.schedule_times.length > 1 && (
                          <Button type="button" variant="danger" size="icon" onClick={() => set("schedule_times", form.schedule_times.filter((_, idx) => idx !== i))}><Trash2 className="h-4 w-4" /></Button>
                        )}
                      </div>
                    ))}
                    <Button type="button" variant="outline" className="w-full" onClick={() => set("schedule_times", [...form.schedule_times, ""])}><Clock className="h-4 w-4" /> Adicionar horário</Button>
                  </div>
                </div>
                <div className="flex items-center justify-between rounded-lg border border-slate-200 p-3">
                  <div><p className="text-sm font-medium">Agendamento ativo</p><p className="text-xs text-slate-500">Pause sem perder a configuração</p></div>
                  <Switch checked={form.schedule_enabled} onChange={(v) => set("schedule_enabled", v)} />
                </div>
              </div>
            )}
          </section>

          <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
            <Button type="button" variant="secondary" onClick={closeModal}>Cancelar</Button>
            <Button type="submit">{editingId ? "Atualizar" : "Criar"}</Button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={!!deleteId}
        title="Excluir automação"
        message="Tem certeza que deseja excluir esta automação? Essa ação não pode ser desfeita."
        onConfirm={remove}
        onCancel={() => setDeleteId(null)}
      />
    </AdminLayout>
  );
}
