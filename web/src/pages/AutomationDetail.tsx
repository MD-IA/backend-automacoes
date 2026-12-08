import { ArrowLeft, KeyRound, Play, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useActions, useAutomation, useConnections, useInbox, useRuns } from '../api/queries';
import type { AutomationInfo } from '../api/types';
import { RunNowModal } from '../components/RunNowModal';
import { SchemaForm } from '../components/SchemaForm';
import { InboxBadge } from '../components/StatusBadge';
import { RunTable } from '../components/RunTable';
import { useToast } from '../components/Toast';
import { Button, Card, ConfirmDialog, CopyButton, ErrorBox, Field, Input, Mono, SectionTitle, Select, Skeleton, Toggle } from '../components/ui';
import { describeCron, formatDateTime, relativeTime } from '../lib/format';
import { useTitle } from '../lib/hooks';

const PRESETS: Array<[string, string]> = [
  ['', 'Sem agendamento (só webhook / manual)'],
  ['*/15 * * * *', 'A cada 15 minutos'],
  ['*/30 * * * *', 'A cada 30 minutos'],
  ['0 * * * *', 'A cada hora'],
  ['0 6 * * *', 'Todo dia às 06:00'],
  ['0 8 * * 1-5', 'Dias úteis às 08:00'],
  ['custom', 'Personalizado (expressão cron)…'],
];
const ZONES = ['America/Sao_Paulo', 'America/Manaus', 'America/Fortaleza', 'America/Cuiaba', 'America/Rio_Branco', 'UTC'];

/** Exemplo de corpo para o curl: usa os campos de entrada que a automação declara (sem segredos). */
function exampleBody(a: AutomationInfo): string {
  const props = a.inputSchema?.properties ?? {};
  const body: Record<string, unknown> = {};
  for (const [k, s] of Object.entries(props)) {
    if (s['x-secret']) continue;
    const t = Array.isArray(s.type) ? s.type[0] : s.type;
    body[k] = s.default ?? (s.enum ? s.enum[0] : t === 'number' || t === 'integer' ? 1 : t === 'boolean' ? false : 'texto');
    if (Object.keys(body).length >= 3) break;
  }
  return JSON.stringify(body);
}

export function AutomationDetail() {
  const { id = '' } = useParams();
  const q = useAutomation(id);
  const runs = useRuns({ automation: id, limit: 10, offset: 0, hideIgnored: false });
  const inbox = useInbox({ automation: id, limit: 5, offset: 0 });
  const connections = useConnections();
  const { enableAutomation, saveAutomation, rotateToken } = useActions();
  const toast = useToast();
  const a = q.data;
  useTitle(a ? a.name : 'Automação');

  const [run, setRun] = useState(false);
  const [rot, setRot] = useState(false);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [conns, setConns] = useState<Record<string, string>>({});
  const [preset, setPreset] = useState('');
  const [custom, setCustom] = useState('');
  const [tz, setTz] = useState('America/Sao_Paulo');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!a) return;
    setConfig(a.config);
    setConns(a.connectionLinks);
    const cron = a.scheduleCron ?? '';
    setPreset(!cron ? '' : PRESETS.some(([c]) => c === cron) ? cron : 'custom');
    setCustom(cron);
    setTz(a.scheduleTz);
    setError(null);
  }, [a?.id, a?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  if (q.error) return <ErrorBox error={q.error} onRetry={() => q.refetch()} />;
  if (!a) return <div className="space-y-4"><Skeleton className="h-8 w-64" /><Skeleton className="h-48" /></div>;

  const url = `${location.origin}${a.webhookPath}`;
  const curl = `curl -X POST '${url}' \\\n  -H 'Content-Type: application/json' \\\n  -d '${exampleBody(a)}'`;
  const cron = preset === 'custom' ? custom.trim() : preset;
  const roles = Object.entries(a.connections);
  const hasConfig = !!a.configSchema?.properties && Object.keys(a.configSchema.properties).length > 0;
  const showSettings = roles.length > 0 || hasConfig || a.triggers.schedule;

  const save = () => {
    setError(null);
    saveAutomation.mutate(
      { id: a.id, body: { config, connections: Object.fromEntries(Object.entries(conns).filter(([, v]) => v)), ...(a.triggers.schedule ? { scheduleCron: cron || null, scheduleTz: tz } : {}) } },
      { onSuccess: () => toast.ok('Configuração salva.'), onError: (e) => setError(e.message) },
    );
  };

  return (
    <>
      <Link to="/automacoes" className="mb-3 inline-flex items-center gap-1 text-sm text-muted hover:text-fg"><ArrowLeft size={15} /> Automações</Link>
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">{a.name}</h1>
          <p className="mt-0.5 text-sm text-muted"><Mono>{a.id}</Mono> · v{a.version}{a.description ? ` · ${a.description}` : ''}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="mr-1 flex items-center gap-2 text-sm">
            <Toggle checked={a.enabled} label={a.enabled ? 'Desligar' : 'Ligar'} onChange={(v) => enableAutomation.mutate({ id: a.id, enabled: v }, { onSuccess: () => toast.ok(v ? 'Automação ligada.' : 'Automação desligada.'), onError: (e) => toast.error(e.message) })} />
            {a.enabled ? 'Ligada' : 'Desligada'}
          </label>
          <Button variant="primary" icon={<Play size={15} />} onClick={() => setRun(true)}>Executar agora</Button>
        </div>
      </div>

      <Card>
        <SectionTitle>Webhook de entrada</SectionTitle>
        <p className="text-sm text-muted">Cadastre esta URL no sistema que vai enviar os dados (método <Mono>POST</Mono>, corpo JSON). O corpo vira a entrada da automação; cada chamada é gravada e processada em segundo plano, com novas tentativas se falhar.</p>
        <div className="mt-3 flex items-center gap-2 rounded-lg border bg-surface-2 p-2"><Mono className="min-w-0 flex-1 break-all">{url}</Mono><CopyButton text={url} /></div>
        <p className="mt-2 text-xs text-[var(--st-partial-fg)]">O final da URL é a senha deste webhook. Não compartilhe. {!a.enabled && 'Automação desligada: os dados chegam, mas são ignorados.'}</p>
        <div className="mt-3">
          <div className="mb-1.5 flex items-center justify-between"><p className="text-xs font-medium text-muted">Exemplo</p><CopyButton text={curl} label="Copiar exemplo" /></div>
          <pre className="scroll-thin overflow-x-auto rounded-lg border bg-surface-2 p-3 font-mono text-xs">{curl}</pre>
        </div>
        <Button className="mt-3" size="sm" icon={<KeyRound size={14} />} onClick={() => setRot(true)}>Gerar novo token</Button>
      </Card>

      {showSettings && (
        <Card className="mt-4">
          <SectionTitle right={<Button variant="primary" size="sm" icon={<Save size={14} />} loading={saveAutomation.isPending} onClick={save}>Salvar</Button>}>Configuração</SectionTitle>
          <div className="space-y-5">
            {error && <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p>}

            {roles.length > 0 && (
              <div>
                <p className="mb-1 text-[13px] font-semibold text-muted uppercase">Conexões padrão</p>
                <p className="mb-3 text-xs text-muted">Usadas quando o corpo do webhook não traz as credenciais. Se o corpo trouxer, ele tem prioridade.</p>
                <div className="grid gap-4 sm:grid-cols-2">
                  {roles.map(([role, req]) => (
                    <Field key={role} label={role} hint={req.description ?? `Aceita: ${req.systems.join(', ')}`}>{(fid) => (
                      <Select id={fid} value={conns[role] ?? ''} onChange={(e) => setConns({ ...conns, [role]: e.target.value })}>
                        <option value="">{req.optional ? '— nenhuma —' : 'Escolha…'}</option>
                        {connections.data?.items.filter((c) => req.systems.includes(c.system)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </Select>
                    )}</Field>
                  ))}
                </div>
                {connections.data && !connections.data.items.length && <p className="mt-2 text-xs text-muted">Ainda não há conexões. Cadastre em <Link to="/conexoes" className="text-accent hover:underline">Conexões</Link>.</p>}
              </div>
            )}

            {hasConfig && (
              <div>
                <p className="mb-2 text-[13px] font-semibold text-muted uppercase">Opções</p>
                <SchemaForm schema={a.configSchema} value={config} onChange={setConfig} />
              </div>
            )}

            {a.triggers.schedule && (
              <div>
                <p className="mb-1 text-[13px] font-semibold text-muted uppercase">Agendamento (opcional)</p>
                <p className="mb-3 text-xs text-muted">Além do webhook, a automação pode rodar sozinha em um horário, usando as conexões e opções acima.{a.enabled && a.scheduleCron && a.nextRunAt ? ` Próxima execução ${relativeTime(a.nextRunAt)} · ${formatDateTime(a.nextRunAt)}.` : ''}</p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Quando" hint={cron ? describeCron(cron) : undefined}>{(fid) => (
                    <Select id={fid} value={preset} onChange={(e) => { setPreset(e.target.value); if (e.target.value !== 'custom') setCustom(e.target.value); }}>
                      {PRESETS.map(([c, l]) => <option key={c || 'none'} value={c}>{l}</option>)}
                    </Select>
                  )}</Field>
                  <Field label="Fuso horário">{(fid) => <Select id={fid} value={tz} onChange={(e) => setTz(e.target.value)}>{ZONES.includes(tz) ? null : <option>{tz}</option>}{ZONES.map((z) => <option key={z}>{z}</option>)}</Select>}</Field>
                  {preset === 'custom' && <Field className="sm:col-span-2" label="Expressão cron" hint="5 campos: minuto hora dia-do-mês mês dia-da-semana. Ex.: */20 8-18 * * 1-5">{(fid) => <Input id={fid} className="font-mono" value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="0 6 * * *" />}</Field>}
                </div>
              </div>
            )}
          </div>
        </Card>
      )}

      <Card pad={false} className="mt-4">
        <div className="flex items-center justify-between px-4 pt-4 sm:px-5"><SectionTitle>Execuções recentes</SectionTitle><Link to={`/execucoes?automation=${a.id}`} className="mb-3 text-xs font-medium text-accent hover:underline">Ver todas</Link></div>
        {runs.data?.items.length ? <RunTable runs={runs.data.items} showAutomation={false} /> : <p className="px-5 pb-5 text-sm text-muted">Ainda não rodou.</p>}
      </Card>

      <Card className="mt-4">
        <div className="flex items-center justify-between"><SectionTitle>Webhooks recebidos</SectionTitle><Link to={`/entrada?automation=${a.id}`} className="mb-3 text-xs font-medium text-accent hover:underline">Ver todos</Link></div>
        {inbox.data?.items.length ? (
          <ul className="divide-y text-sm">{inbox.data.items.map((r) => <li key={r.id} className="flex items-center justify-between gap-3 py-2"><span className="text-muted">{relativeTime(r.receivedAt)}</span><span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{r.payloadPreview}</span><InboxBadge s={r.status} /></li>)}</ul>
        ) : <p className="text-sm text-muted">Nenhum webhook recebido ainda.</p>}
      </Card>

      {run && <RunNowModal open onClose={() => setRun(false)} automation={a} />}
      <ConfirmDialog open={rot} danger title="Gerar novo token?" confirmLabel="Gerar novo token" loading={rotateToken.isPending} onClose={() => setRot(false)} onConfirm={() => rotateToken.mutate(a.id, { onSuccess: () => { toast.ok('Novo token gerado. Atualize a URL no sistema que envia os dados.'); setRot(false); }, onError: (e) => toast.error(e.message) })}>
        A URL atual deixa de funcionar imediatamente: o token antigo é recusado e os dados que o sistema de origem enviar para ela são perdidos até você cadastrar a nova URL lá.
      </ConfirmDialog>
    </>
  );
}
