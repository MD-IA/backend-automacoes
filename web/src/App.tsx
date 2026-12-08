import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { onUnauthorized } from './api/client';
import { useMe } from './api/queries';
import { Layout } from './components/Layout';
import { ErrorBox, Spinner } from './components/ui';
import { ApiError } from './api/client';
import { Automations } from './pages/Automations';
import { Connections } from './pages/Connections';
import { InboxPage } from './pages/Inbox';
import { AuditPage } from './pages/Audit';
import { InstanceDetail } from './pages/InstanceDetail';
import { Instances } from './pages/Instances';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { RunDetail } from './pages/RunDetail';
import { Runs } from './pages/Runs';
import { SearchPage } from './pages/Search';

function RequireAuth({ children }: { children: React.ReactNode }) {
  const me = useMe();
  const loc = useLocation();
  const nav = useNavigate();
  const qc = useQueryClient();
  useEffect(
    () =>
      onUnauthorized(() => {
        qc.removeQueries({ queryKey: ['me'] });
        nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`);
      }),
    [nav, qc, loc.pathname, loc.search],
  );
  if (me.isLoading) return <div className="flex min-h-screen items-center justify-center"><Spinner className="h-6 w-6" /></div>;
  if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (me.error) return <div className="mx-auto max-w-md p-8"><ErrorBox error={me.error} onRetry={() => me.refetch()} /></div>;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<RequireAuth><Layout /></RequireAuth>}>
        <Route index element={<Overview />} />
        <Route path="execucoes" element={<Runs />} />
        <Route path="execucoes/:id" element={<RunDetail />} />
        <Route path="busca" element={<SearchPage />} />
        <Route path="automacoes" element={<Automations />} />
        <Route path="instancias" element={<Instances />} />
        <Route path="instancias/:id" element={<InstanceDetail />} />
        <Route path="conexoes" element={<Connections />} />
        <Route path="entrada" element={<InboxPage />} />
        <Route path="auditoria" element={<AuditPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
