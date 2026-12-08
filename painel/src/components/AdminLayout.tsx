import { Activity, FileHeart, Home, ListChecks, LogOut, Search } from "lucide-react";
import type { ReactNode } from "react";
import { NavLink, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import clsx from "clsx";
import { supabase } from "../lib/supabase";
import { Button, Logo } from "./ui";

const links = [
  { to: "/", label: "Início", icon: Home, end: true },
  { to: "/admin/automacoes", label: "Automações", icon: ListChecks },
  { to: "/admin/prontuarios", label: "Prontuários", icon: FileHeart },
  { to: "/execucoes", label: "Execuções", icon: Activity },
  { to: "/busca", label: "Busca", icon: Search },
];

export default function AdminLayout({ title, subtitle, actions, children }: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  const navigate = useNavigate();

  const logout = async () => {
    await supabase.auth.signOut();
    toast.success("Logout realizado");
    navigate("/auth");
  };

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-30 border-b border-slate-200/70 bg-white/80 backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4">
          <div className="flex items-center gap-6">
            <div className="flex items-center gap-2.5 font-semibold tracking-tight">
              <Logo />
              <span className="hidden sm:inline">Automações CRM</span>
            </div>
            <nav className="flex gap-1 rounded-xl bg-slate-100/70 p-1">
              {links.map(({ to, label, icon: Icon, end }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={end}
                  className={({ isActive }) =>
                    clsx(
                      "flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium transition-all",
                      isActive ? "bg-white text-brand-700 shadow-sm" : "text-slate-500 hover:text-slate-900",
                    )
                  }
                >
                  <Icon className="h-4 w-4" />
                  <span className="hidden sm:inline">{label}</span>
                </NavLink>
              ))}
            </nav>
          </div>
          <Button variant="ghost" size="sm" onClick={logout}>
            <LogOut className="h-4 w-4" /> Sair
          </Button>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-10">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight text-slate-900">{title}</h1>
            {subtitle && <p className="mt-1.5 text-sm text-slate-500">{subtitle}</p>}
          </div>
          {actions}
        </div>
        {children}
      </main>
    </div>
  );
}
