import { Terminal } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, post, setCsrf } from '../api/client';
import { useMe, useStatus } from '../api/queries';
import { useQueryClient } from '@tanstack/react-query';
import { Button, CopyButton, Ecg, Field, Input } from '../components/ui';

export function Login() {
  const [params] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const me = useMe();
  const status = useStatus();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = params.get('next') && params.get('next')!.startsWith('/') ? params.get('next')! : '/';

  if (me.data) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ csrf: string }>('/api/login', { username, password });
      setCsrf(r.csrf);
      await qc.invalidateQueries({ queryKey: ['me'] });
      nav(next, { replace: true });
    } catch (err) {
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
        <Ecg className="mb-6 h-14" />
        <div className="mb-6 flex flex-col items-center text-center">
          <p className="text-[15px] font-semibold tracking-tight">MD.IA</p>
          <p className="mt-0.5 text-xs font-semibold tracking-[0.18em] text-eyebrow uppercase">Automações</p>
          <hr className="rule-gold mt-3" />
          <h1 className="mt-5 text-2xl font-semibold tracking-tight">Entre na sua conta</h1>
          <p className="mt-1 text-sm text-muted">Acompanhe execuções e logs.</p>
        </div>
        <form onSubmit={submit} className="card-surface space-y-4 rounded-2xl border p-5 shadow-[var(--shadow)]">
          <Field label="Usuário">{(id) => <Input id={id} autoFocus autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />}</Field>
          <Field label="Senha">{(id) => <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />}</Field>
          {error && (
            <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-sm text-danger">
              {error}
            </p>
          )}
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!username || !password}>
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
