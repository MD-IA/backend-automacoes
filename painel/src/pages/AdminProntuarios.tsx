import { DndContext, closestCenter, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import AdminLayout from "../components/AdminLayout";
import SortableItem from "../components/SortableRow";
import { Badge, Button, Card, CardHeader, ConfirmModal, EmptyState, Input, Label, Modal, Spinner, Switch } from "../components/ui";
import { supabase } from "../lib/supabase";
import type { Prontuario } from "../lib/types";

export default function AdminProntuarios() {
  const [items, setItems] = useState<Prontuario[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [visible, setVisible] = useState(true);
  const [deleteId, setDeleteId] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.from("prontuarios").select("*").order("display_order", { ascending: true });
    if (error) toast.error("Erro ao carregar prontuários", { description: error.message });
    setItems((data as Prontuario[]) ?? []);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const reset = () => {
    setEditingId(null);
    setName("");
    setVisible(true);
  };

  const openNew = () => {
    reset();
    setOpen(true);
  };

  const openEdit = (p: Prontuario) => {
    setEditingId(p.id);
    setName(p.name);
    setVisible(p.is_visible);
    setOpen(true);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return toast.error("O nome do prontuário é obrigatório");
    const nextOrder = items.length ? Math.max(...items.map((i) => i.display_order || 0)) + 1 : 1;
    const { error } = editingId
      ? await supabase.from("prontuarios").update({ name: name.trim(), is_visible: visible }).eq("id", editingId)
      : await supabase.from("prontuarios").insert([{ name: name.trim(), is_visible: visible, display_order: nextOrder }]);
    if (error) return toast.error("Erro ao salvar prontuário", { description: error.message });
    toast.success(editingId ? "Prontuário atualizado" : "Prontuário criado");
    setOpen(false);
    reset();
    load();
  };

  const remove = async () => {
    if (!deleteId) return;
    const { error } = await supabase.from("prontuarios").delete().eq("id", deleteId);
    setDeleteId(null);
    if (error) return toast.error("Erro ao excluir prontuário", { description: error.message });
    toast.success("Prontuário excluído");
    load();
  };

  const toggleVisible = async (p: Prontuario) => {
    setItems((prev) => prev.map((i) => (i.id === p.id ? { ...i, is_visible: !p.is_visible } : i)));
    const { error } = await supabase.from("prontuarios").update({ is_visible: !p.is_visible }).eq("id", p.id);
    if (error) {
      toast.error("Erro ao atualizar visibilidade", { description: error.message });
      load();
    }
  };

  const onDragEnd = async ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = arrayMove(items, items.findIndex((i) => i.id === active.id), items.findIndex((i) => i.id === over.id));
    setItems(next.map((p, idx) => ({ ...p, display_order: idx + 1 })));
    const results = await Promise.all(next.map((p, idx) => supabase.from("prontuarios").update({ display_order: idx + 1 }).eq("id", p.id)));
    const failed = results.find((r) => r.error);
    if (failed?.error) toast.error("Erro ao atualizar ordem", { description: failed.error.message });
    else toast.success("Ordem atualizada");
    load();
  };

  return (
    <AdminLayout
      title="Prontuários"
      subtitle="Tipos de prontuário disponíveis no sistema"
      actions={<Button onClick={openNew}><Plus className="h-4 w-4" /> Novo prontuário</Button>}
    >
      <Card>
        <CardHeader title="Prontuários cadastrados" description={`${items.length} no sistema. Arraste pelo ícone para reordenar.`} />
        {loading ? (
          <div className="flex justify-center py-14"><Spinner /></div>
        ) : items.length === 0 ? (
          <EmptyState message="Nenhum prontuário cadastrado ainda" action={<Button onClick={openNew}>Criar primeiro prontuário</Button>} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="w-12 px-4 py-3" />
                  <th className="w-20 px-4 py-3">Ordem</th>
                  <th className="px-4 py-3">Nome</th>
                  <th className="w-28 px-4 py-3 text-center">Visível</th>
                  <th className="w-28 px-4 py-3 text-center">Ações</th>
                </tr>
              </thead>
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={items.map((i) => i.id)} strategy={verticalListSortingStrategy}>
                  <tbody>
                    {items.map((p) => (
                      <SortableItem key={p.id} id={p.id} as="tr">
                        {(handle) => (
                          <>
                            <td className="border-b border-slate-100 px-4 py-3">{handle}</td>
                            <td className="border-b border-slate-100 px-4 py-3"><Badge tone="brand">#{p.display_order}</Badge></td>
                            <td className="border-b border-slate-100 px-4 py-3 font-medium">{p.name}</td>
                            <td className="border-b border-slate-100 px-4 py-3">
                              <div className="flex justify-center"><Switch checked={p.is_visible} onChange={() => toggleVisible(p)} /></div>
                            </td>
                            <td className="border-b border-slate-100 px-4 py-3">
                              <div className="flex justify-center gap-1">
                                <Button variant="ghost" size="icon" aria-label="Editar" onClick={() => openEdit(p)}><Pencil className="h-4 w-4" /></Button>
                                <Button variant="danger" size="icon" aria-label="Excluir" onClick={() => setDeleteId(p.id)}><Trash2 className="h-4 w-4" /></Button>
                              </div>
                            </td>
                          </>
                        )}
                      </SortableItem>
                    ))}
                  </tbody>
                </SortableContext>
              </DndContext>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={open}
        onClose={() => { setOpen(false); reset(); }}
        title={editingId ? "Editar prontuário" : "Novo prontuário"}
        description={editingId ? "Atualize as informações do prontuário" : "Adicione um novo tipo de prontuário"}
      >
        <form onSubmit={save} className="space-y-4">
          <div>
            <Label htmlFor="p-name">Nome do prontuário *</Label>
            <Input id="p-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex: Tasy, HiDoctor, Amplimed" required autoFocus />
          </div>
          <div className="flex items-center justify-between rounded-lg border border-slate-200 p-3">
            <div>
              <p className="text-sm font-medium">Visível para usuários</p>
              <p className="text-xs text-slate-500">Quando desativado, não aparece na tela da conta</p>
            </div>
            <Switch checked={visible} onChange={setVisible} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => { setOpen(false); reset(); }}>Cancelar</Button>
            <Button type="submit">{editingId ? "Atualizar" : "Criar"}</Button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={!!deleteId}
        title="Excluir prontuário"
        message="Tem certeza que deseja excluir este prontuário? Essa ação não pode ser desfeita."
        onConfirm={remove}
        onCancel={() => setDeleteId(null)}
      />
    </AdminLayout>
  );
}
