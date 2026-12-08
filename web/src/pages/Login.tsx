import { Terminal, Workflow } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, post, setCsrf } from '../api/client';
import { useMe, useStatus } from '../api/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Button, CopyButton, Field, Input } from '../components/ui';

export function Login() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const me = useMe();
  const status = useStatus();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [needCode, setNeedCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Só caminhos internos: "//site.com" ou "/\\site.com" levariam o usuário para fora depois do login (open redirect)
  const rawNext = params.get('next') ?? '';
  const next = /^\/(?![/\\])/.test(rawNext) ? rawNext : '/';

  if (me.data) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ csrf: string }>('/api/login', { username, password, code: needCode ? code : undefined });
      setCsrf(r.csrf);
      await qc.invalidateQueries({ queryKey: ['me'] });
      nav(next, { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.extra.mfaRequired === true) {
        if (needCode) setError(err.message);
        setNeedCode(true);
        setCode('');
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Não foi possível entrar');
    } finally {
      setBusy(false);
    }
  };

  const noUsers = status.data && !status.data.hasUsers;
  const cmd = 'docker compose exec -it sync-contatos node dist/ctl.js user:add --username=seu-usuario';
  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-accent text-accent-fg shadow-lg">
            <Workflow size={24} />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight">Automações</h1>
          <p className="mt-1 text-sm text-muted">Entre para acompanhar execuções e logs.</p>
        </div>
        <form onSubmit={submit} className="space-y-4 rounded-2xl border bg-surface p-5 shadow-[var(--shadow)]">
          <Field label="Usuário">{(id) => <Input id={id} autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />}</Field>
          <Field label="Senha">{(id) => <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} readOnly={needCode} />}</Field>
          {needCode && (
            <Field label="Código do aplicativo autenticador">
              {(id) => (
                <Input
                  id={id}
                  autoFocus
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9 ]*"
                  maxLength={7}
                  placeholder="123 456"
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ''))}
                />
              )}
            </Field>
          )}
          {error && (
            <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
              {error}
            </p>
          )}
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!username || !password || (needCode && code.replace(/\D/g, '').length !== 6)}>
            Entrar
          </Button>
        </form>
        {noUsers && (
          <div className="mt-4 rounded-xl border border-[var(--st-partial-dot)]/40 bg-[var(--st-partial-bg)] p-4 text-sm text-[var(--st-partial-fg)]">
            <p className="flex items-center gap-1.5 font-medium">
              <Terminal size={15} /> Nenhum usuário cadastrado ainda
            </p>
            <p className="mt-1">Crie o primeiro no terminal da VPS (na pasta do projeto):</p>
            <code className="mt-2 block rounded-lg bg-black/10 p-2 text-[12px] break-all">{cmd}</code>
            <CopyButton text={cmd} className="mt-1" />
          </div>
        )}
      </div>
    </div>
  );
}
