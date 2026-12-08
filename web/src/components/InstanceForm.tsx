import { useEffect, useState } from 'react';
import { useActions, useAutomations, useConnections } from '../api/queries';
import type { InstanceView } from '../api/types';
import { describeCron } from '../lib/format';
import { SchemaForm } from './SchemaForm';
import { useToast } from './Toast';
import { Button, Field, Input, Modal, Select, Toggle } from './ui';

const PRESETS: Array<[string, string]> = [
  ['', 'Sem agendamento (só manual / webhook)'],
  ['*/15 * * * *', 'A cada 15 minutos'],
  ['*/30 * * * *', 'A cada 30 minutos'],
  ['0 * * * *', 'A cada hora'],
  ['0 6 * * *', 'Todo dia às 06:00'],
  ['0 8 * * 1-5', 'Dias úteis às 08:00'],
  ['custom', 'Personalizado (expressão cron)…'],
];
const ZONES = ['America/Sao_Paulo', 'America/Manaus', 'America/Fortaleza', 'America/Cuiaba', 'America/Rio_Branco', 'UTC'];

export function InstanceFormModal({ open, onClose, instance, automationId, onSaved }: { open: boolean; onClose: () => void; instance?: InstanceView; automationId?: string; onSaved?: (i: InstanceView) => void }) {
  const toast = useToast();
  const automations = useAutomations();
  const connections = useConnections();
  const { saveInstance } = useActions();
  const editing = !!instance;

  const [autoId, setAutoId] = useState(instance?.automationId ?? automationId ?? '');
  const [name, setName] = useState(instance?.name ?? '');
  const [scope, setScope] = useState(instance?.scope ?? '');
  const [preset, setPreset] = useState('');
  const [custom, setCustom] = useState('');
  const [tz, setTz] = useState(instance?.scheduleTz ?? 'America/Sao_Paulo');
  const [config, setConfig] = useState<Record<string, unknown>>(instance?.config ?? {});
  const [conns, setConns] = useState<Record<string, string>>(instance?.connections ?? {});
  const [enabled, setEnabled] = useState(instance?.enabled ?? false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setAutoId(instance?.automationId ?? automationId ?? '');
    setName(instance?.name ?? '');
    setScope(instance?.scope ?? '');
    const cron = instance?.scheduleCron ?? '';
    setPreset(!cron ? '' : PRESETS.some(([c]) => c === cron) ? cron : 'custom');
    setCustom(cron);
    setTz(instance?.scheduleTz ?? 'America/Sao_Paulo');
    setConfig(instance?.config ?? {});
    setConns(instance?.connections ?? {});
    setEnabled(instance?.enabled ?? false);
    setError(null);
  }, [open, instance, automationId]);

  const def = automations.data?.items.find((a) => a.id === autoId);
  const cron = preset === 'custom' ? custom.trim() : preset;
  const canSchedule = def?.triggers.schedule ?? false;

  const submit = () => {
    setError(null);
    const body: Record<string, unknown> = { name: name.trim(), scope: scope.trim() || null, config, connections: Object.fromEntries(Object.entries(conns).filter(([, v]) => v)), scheduleCron: canSchedule ? cron || null : null, scheduleTz: tz, enabled };
    if (!editing) body.automationId = autoId;
    saveInstance.mutate({ id: instance?.id, body }, {
      onSuccess: (i) => { toast.ok(editing ? 'Instância salva.' : 'Instância criada.'); onSaved?.(i); onClose(); },
      onError: (e) => setError(e.message),
    });
  };

  return (
    <Modal open={open} onClose={onClose} wide title={editing ? `Editar instância · ${instance!.name}` : 'Nova instância'}
      footer={<><Button onClick={onClose}>Cancelar</Button><Button variant="primary" loading={saveInstance.isPending} disabled={!name.trim() || !autoId} onClick={submit}>{editing ? 'Salvar' : 'Criar instância'}</Button></>}>
      <div className="space-y-5">
        {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Automação" required>{(id) => (
            <Select id={id} value={autoId} disabled={editing || !!automationId} onChange={(e) => { setAutoId(e.target.value); setConfig({}); setConns({}); }}>
              <option value="">Escolha…</option>
              {automations.data?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          )}</Field>
          <Field label="Nome" required hint="Como esta instância aparece nas listas.">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex.: Clínica Dorta" />}</Field>
          <Field label="Escopo (clínica)" hint="Agrupa execuções e logs desta clínica. Ex.: clinica-dorta.">{(id) => <Input id={id} value={scope} onChange={(e) => setScope(e.target.value)} placeholder="clinica-dorta" />}</Field>
          <div className="flex items-end justify-between gap-4 rounded-lg border px-3 py-2.5">
            <div><p className="text-[13px] font-medium">Ligada</p><p className="text-xs text-muted">Desligada: não dispara agendamento nem processa webhooks.</p></div>
            <Toggle checked={enabled} onChange={setEnabled} label="Ligada" />
          </div>
        </div>

        {def && canSchedule && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Agendamento" hint={cron ? describeCron(cron) : undefined}>{(id) => (
              <Select id={id} value={preset} onChange={(e) => { setPreset(e.target.value); if (e.target.value !== 'custom') setCustom(e.target.value); }}>
                {PRESETS.map(([c, l]) => <option key={c || 'none'} value={c}>{l}</option>)}
              </Select>
            )}</Field>
            <Field label="Fuso horário">{(id) => <Select id={id} value={tz} onChange={(e) => setTz(e.target.value)}>{ZONES.includes(tz) ? null : <option>{tz}</option>}{ZONES.map((z) => <option key={z}>{z}</option>)}</Select>}</Field>
            {preset === 'custom' && <Field className="sm:col-span-2" label="Expressão cron" hint="5 campos: minuto hora dia-do-mês mês dia-da-semana. Ex.: */20 8-18 * * 1-5">{(id) => <Input id={id} className="font-mono" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="0 6 * * *" />}</Field>}
          </div>
        )}

        {def && Object.keys(def.connections).length > 0 && (
          <div>
            <p className="mb-2 text-[13px] font-semibold text-muted uppercase">Conexões (credenciais)</p>
            <div className="grid gap-4 sm:grid-cols-2">
              {Object.entries(def.connections).map(([role, req]) => (
                <Field key={role} label={role} hint={req.description ?? `Aceita: ${req.systems.join(', ')}`}>{(id) => (
                  <Select id={id} value={conns[role] ?? ''} onChange={(e) => setConns({ ...conns, [role]: e.target.value })}>
                    <option value="">{req.optional ? '— nenhuma —' : 'Escolha…'}</option>
                    {connections.data?.items.filter((c) => req.systems.includes(c.system)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </Select>
                )}</Field>
              ))}
            </div>
            {connections.data && !connections.data.items.length && <p className="mt-2 text-xs text-muted">Ainda não há conexões. Cadastre em “Conexões”.</p>}
          </div>
        )}

        {def?.configSchema?.properties && Object.keys(def.configSchema.properties).length > 0 && (
          <div>
            <p className="mb-2 text-[13px] font-semibold text-muted uppercase">Configuração</p>
            <SchemaForm schema={def.configSchema} value={config} onChange={setConfig} />
          </div>
        )}
      </div>
    </Modal>
  );
}
