import { Activity, Boxes, ChevronDown, Inbox, KeyRound, LayoutDashboard, LogOut, Menu, Monitor, Moon, Plug, Search, ShieldCheck, Sun, Workflow, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { ApiError, post, setCsrf } from '../api/client';
import { useMe } from '../api/queries';
import { cn } from '../lib/cn';
import { useTheme, type ThemeChoice } from '../lib/theme';
import { useQueryClient } from '@tanstack/react-query';
import { useToast } from './Toast';
import { Button, Field, IconButton, Input, Modal, Segmented } from './ui';

const NAV = [
  { to: '/', label: 'Painel', icon: LayoutDashboard, end: true },
  { to: '/execucoes', label: 'Execuções', icon: Activity },
  { to: '/busca', label: 'Busca nos logs', icon: Search },
  { to: '/automacoes', label: 'Automações', icon: Workflow },
  { to: '/instancias', label: 'Instâncias', icon: Boxes },
  { to: '/conexoes', label: 'Conexões', icon: Plug },
  { to: '/entrada', label: 'Webhooks recebidos', icon: Inbox },
  { to: '/auditoria', label: 'Auditoria', icon: ShieldCheck, admin: true },
];
const ROLE_LABEL: Record<string, string> = { admin: 'Administrador', operator: 'Operador', viewer: 'Somente leitura' };

export function Layout() {
  const [drawer, setDrawer] = useState(false);
  const loc = useLocation();
  useEffect(() => setDrawer(false), [loc.pathname]);
  const me = useMe();
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[15rem_1fr]">
      {drawer && <div className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setDrawer(false)} />}
      <aside className={cn('fixed inset-y-0 left-0 z-40 flex w-60 flex-col border-r bg-surface transition-transform lg:sticky lg:top-0 lg:h-screen lg:translate-x-0', drawer ? 'translate-x-0' : '-translate-x-full')}>
        <div className="flex h-14 items-center gap-2.5 px-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-accent-fg">
            <Workflow size={17} />
          </div>
          <span className="font-semibold tracking-tight">Automações</span>
          <IconButton label="Fechar menu" className="ml-auto lg:hidden" onClick={() => setDrawer(false)}>
            <X size={18} />
          </IconButton>
        </div>
        <nav className="scroll-thin flex-1 space-y-0.5 overflow-y-auto px-2.5 py-2">
          {NAV.filter((n) => !n.admin || me.data?.user.role === 'admin').map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={({ isActive }) => cn('flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium transition-colors', isActive ? 'bg-accent-soft text-accent' : 'text-muted hover:bg-surface-2 hover:text-fg')}>
              <n.icon size={17} />
              {n.label}
            </NavLink>
          ))}
        </nav>
        <p className="px-4 pb-3 text-[11px] leading-snug text-faint">Execuções e logs são guardados por {me.data?.retentionDays ?? 30} dias.</p>
      </aside>

      <div className="min-w-0">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b bg-surface/85 px-3 backdrop-blur sm:px-5">
          <IconButton label="Abrir menu" className="lg:hidden" onClick={() => setDrawer(true)}>
            <Menu size={19} />
          </IconButton>
          <QuickSearch />
          <div className="ml-auto">
            <UserMenu />
          </div>
        </header>
        <main className="mx-auto max-w-[1280px] px-3 py-5 sm:px-6 sm:py-7">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

function QuickSearch() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (q.trim().length >= 2) nav(`/busca?q=${encodeURIComponent(q.trim())}`);
  };
  return (
    <form onSubmit={submit} className="relative w-full max-w-sm" role="search">
      <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint" />
      <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar paciente, telefone ou erro…" className="pl-9" aria-label="Buscar nos logs" />
    </form>
  );
}

function UserMenu() {
  const { data } = useMe();
  const [open, setOpen] = useState(false);
  const [pw, setPw] = useState(false);
  const [theme, setTheme] = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const nav = useNavigate();
  const qc = useQueryClient();
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, []);
  const logout = async () => {
    try {
      await post('/api/logout');
    } finally {
      setCsrf('');
      qc.clear();
      nav('/login');
    }
  };
  const name = data?.user.username ?? '';
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(!open)} className="flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface-2" aria-haspopup="menu" aria-expanded={open}>
        <span className="flex h-7 w-7 items-center justify-center rounded-full bg-accent-soft text-xs font-semibold text-accent uppercase">{name.slice(0, 2)}</span>
        <span className="hidden max-w-32 truncate text-sm font-medium sm:block">{name}</span>
        <ChevronDown size={14} className="text-faint" />
      </button>
      {open && (
        <div role="menu" className="slide-in absolute right-0 mt-2 w-64 rounded-xl border bg-surface p-3 shadow-[var(--shadow-lg)]">
          <p className="px-1 text-sm font-medium">{name}</p>
          <p className="px-1 pb-3 text-xs text-muted">
            {ROLE_LABEL[data?.user.role ?? ''] ?? data?.user.role} · {data?.user.mfa ? 'MFA ligado' : 'sem MFA'}
          </p>
          <p className="px-1 pb-2 text-xs text-muted">Tema</p>
          <ThemeSwitch value={theme} onChange={setTheme} />
          <div className="my-3 border-t" />
          <button role="menuitem" onClick={() => (setOpen(false), setPw(true))} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm hover:bg-surface-2">
            <KeyRound size={15} /> Alterar senha
          </button>
          <button role="menuitem" onClick={logout} className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-sm hover:bg-surface-2">
            <LogOut size={15} /> Sair
          </button>
        </div>
      )}
      <PasswordModal open={pw} onClose={() => setPw(false)} />
    </div>
  );
}

function ThemeSwitch({ value, onChange }: { value: ThemeChoice; onChange: (c: ThemeChoice) => void }) {
  const opts: Array<[ThemeChoice, string, typeof Sun]> = [['system', 'Auto', Monitor], ['light', 'Claro', Sun], ['dark', 'Escuro', Moon]];
  return <Segmented value={value} onChange={onChange} options={opts.map(([id, label]) => ({ id, label }))} />;
}

function PasswordModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ csrf: string }>('/api/me/password', { current: cur, next });
      setCsrf(r.csrf);
      toast.ok('Senha alterada. As outras sessões foram encerradas.');
      setCur('');
      setNext('');
      onClose();
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.message : 'Não foi possível alterar a senha');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Alterar senha" footer={<><Button onClick={onClose}>Cancelar</Button><Button variant="primary" loading={busy} onClick={() => submit()}>Salvar</Button></>}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Senha atual">{(id) => <Input id={id} type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />}</Field>
        <Field label="Nova senha" hint="Mínimo de 10 caracteres." error={err}>{(id) => <Input id={id} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />}</Field>
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  );
}
