import { Play } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../api/client';
import { useActions, useAutomations } from '../api/queries';
import type { InstanceView } from '../api/types';
import { SchemaForm } from './SchemaForm';
import { useToast } from './Toast';
import { Button, Modal } from './ui';

/** "Executar agora": formulário gerado do esquema de entrada da automação. */
export function RunNowModal({ open, onClose, instance }: { open: boolean; onClose: () => void; instance: InstanceView }) {
  const automations = useAutomations();
  const { runInstance } = useActions();
  const toast = useToast();
  const nav = useNavigate();
  const [input, setInput] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);
  const def = automations.data?.items.find((a) => a.id === instance.automationId);
  useEffect(() => void (open && (setInput({}), setError(null))), [open]);

  const go = () => {
    setError(null);
    runInstance.mutate({ id: instance.id, input }, {
      onSuccess: (r) => { toast.ok('Execução iniciada.'); onClose(); nav(`/execucoes/${r.runId}`); },
      onError: (e) => {
        setError(e.message);
        if (e instanceof ApiError && e.status === 409 && typeof e.extra.runId === 'string') nav(`/execucoes/${e.extra.runId}`);
      },
    });
  };
  const hasFields = !!def?.inputSchema?.properties && Object.keys(def.inputSchema.properties).length > 0;
  return (
    <Modal open={open} onClose={onClose} title={`Executar agora · ${instance.name}`} footer={<><Button onClick={onClose}>Cancelar</Button><Button variant="primary" icon={<Play size={15} />} loading={runInstance.isPending} onClick={go}>Executar</Button></>}>
      <div className="space-y-4">
        {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}
        <p className="text-sm text-muted">A execução roda com as credenciais da instância. Deixe tudo em branco para o comportamento normal.</p>
        {hasFields ? <SchemaForm schema={def!.inputSchema} value={input} onChange={setInput} /> : <p className="text-sm text-muted">Esta automação não pede nenhum dado de entrada.</p>}
      </div>
    </Modal>
  );
}
