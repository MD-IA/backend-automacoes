import { keepPreviousData, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { setTimezone } from '../lib/format';
import { del, get, patch, post, qs, setCsrf } from './client';
import type { AuditEntry, AutomationInfo, ConnectionView, ErrorGroup, EventRow, InboxRow, InstanceView, ItemRow, ItemStatus, Me, Overview, Page, RunDetail, RunSummary, SearchHit } from './types';

const LIVE = new Set(['running', 'queued']);

export const useMe = () =>
  useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      const m = await get<Me>('/api/me');
      setCsrf(m.csrf);
      setTimezone(m.timezone);
      return m;
    },
    retry: false,
    staleTime: Infinity,
  });

export const useStatus = () => useQuery({ queryKey: ['status'], queryFn: () => get<{ hasUsers: boolean }>('/api/status'), staleTime: 60_000 });

export const useOverview = () => useQuery({ queryKey: ['overview'], queryFn: () => get<Overview>('/api/overview'), refetchInterval: 10_000 });

export interface RunsParams {
  automation?: string;
  instance?: string;
  scope?: string;
  status?: string[];
  trigger?: string;
  hideIgnored?: boolean;
  since?: number;
  limit: number;
  offset: number;
}
export const useRuns = (p: RunsParams) =>
  useQuery({ queryKey: ['runs', p], queryFn: () => get<Page<RunSummary>>('/api/runs' + qs({ ...p })), refetchInterval: 8_000, placeholderData: keepPreviousData });

export const useRun = (id: string) =>
  useQuery({
    queryKey: ['run', id],
    queryFn: () => get<RunDetail>(`/api/runs/${id}`),
    refetchInterval: (q) => (q.state.data && (LIVE.has(q.state.data.status) || q.state.data.live) ? 2000 : false),
  });

/**
 * Busca incremental: enquanto a execução roda, cada atualização pede só o que chegou depois do último id
 * (`after`) e junta ao que já está na tela, em vez de baixar milhares de linhas a cada 2 s.
 */
async function incremental<T extends { id: number }>(qc: QueryClient, key: unknown[], url: (after: number) => string, cap: number) {
  const prev = qc.getQueryData<{ items: T[]; lastId: number }>(key);
  const after = prev?.lastId ?? 0;
  const r = await get<{ items: T[]; lastId: number }>(url(after));
  if (!prev || after === 0) return r;
  const items = prev.items.concat(r.items);
  return { items: items.length > cap ? items.slice(items.length - cap) : items, lastId: r.lastId || prev.lastId };
}

export const useRunEvents = (id: string, p: { level?: string; kind?: string; q?: string }, live: boolean) => {
  const qc = useQueryClient();
  const key = ['run-events', id, p];
  return useQuery({
    queryKey: key,
    queryFn: () => incremental<EventRow>(qc, key, (after) => `/api/runs/${id}/events` + qs({ ...p, after: after || undefined, limit: 3000 }), 5000),
    refetchInterval: live ? 2000 : false,
    placeholderData: keepPreviousData,
  });
};

export const useRunItems = (id: string, p: { status?: ItemStatus; q?: string }, live: boolean) => {
  const qc = useQueryClient();
  const key = ['run-items', id, p];
  return useQuery({
    queryKey: key,
    queryFn: () => incremental<ItemRow>(qc, key, (after) => `/api/runs/${id}/items` + qs({ ...p, after: after || undefined, limit: 2000 }), 5000),
    refetchInterval: live ? 3000 : false,
    placeholderData: keepPreviousData,
  });
};

export const useAudit = (p: { user?: string; action?: string }) =>
  useQuery({ queryKey: ['audit', p], queryFn: () => get<{ items: AuditEntry[]; nextBefore: number | null }>('/api/audit' + qs({ ...p, limit: 300 })), refetchInterval: 30_000, placeholderData: keepPreviousData });

/** O que o perfil do usuário logado pode fazer (o servidor confere de novo; isto só esconde botões). */
export function useCan() {
  const role = useMe().data?.user.role ?? 'viewer';
  return { operate: role === 'admin' || role === 'operator', admin: role === 'admin', role };
}

export const useRunErrors = (id: string, live: boolean) =>
  useQuery({ queryKey: ['run-errors', id], queryFn: () => get<{ items: ErrorGroup[] }>(`/api/runs/${id}/errors`), refetchInterval: live ? 4000 : false });

export const useSearch = (p: { q: string; in: 'events' | 'items'; automation?: string; level?: string; since?: number }) =>
  useQuery({ queryKey: ['search', p], queryFn: () => get<{ items: SearchHit[] }>('/api/search' + qs({ ...p, limit: 200 })), enabled: p.q.trim().length >= 2, placeholderData: keepPreviousData });

export const useAutomations = () => useQuery({ queryKey: ['automations'], queryFn: () => get<{ items: AutomationInfo[] }>('/api/automations'), staleTime: 60_000 });
export const useInstances = (automation?: string) => useQuery({ queryKey: ['instances', automation], queryFn: () => get<{ items: InstanceView[] }>('/api/instances' + qs({ automation })), refetchInterval: 15_000 });
export const useInstance = (id: string) => useQuery({ queryKey: ['instance', id], queryFn: () => get<InstanceView>(`/api/instances/${id}`), refetchInterval: 15_000 });
export const useConnections = () => useQuery({ queryKey: ['connections'], queryFn: () => get<{ items: ConnectionView[]; keyConfigured: boolean }>('/api/connections') });
export const useInbox = (p: { instance?: string; status?: string; limit: number; offset: number }) =>
  useQuery({ queryKey: ['inbox', p], queryFn: () => get<{ items: InboxRow[]; total: number; limit: number }>('/api/inbox' + qs({ ...p })), refetchInterval: 8_000, placeholderData: keepPreviousData });
export const useInboxRow = (id: number | null) => useQuery({ queryKey: ['inbox-row', id], queryFn: () => get<InboxRow>(`/api/inbox/${id}`), enabled: id !== null });

/** Mutações: já invalidam as listas afetadas. */
export function useActions() {
  const qc = useQueryClient();
  const refresh = (...keys: string[]) => keys.forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
  return {
    enableInstance: useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => post<InstanceView>(`/api/instances/${id}/${enabled ? 'enable' : 'disable'}`), onSuccess: () => refresh('instances', 'instance', 'overview') }),
    saveInstance: useMutation({
      mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) => (id ? patch<InstanceView>(`/api/instances/${id}`, body) : post<InstanceView>('/api/instances', body)),
      onSuccess: () => refresh('instances', 'instance', 'automations', 'overview'),
    }),
    deleteInstance: useMutation({ mutationFn: (id: string) => del(`/api/instances/${id}`), onSuccess: () => refresh('instances', 'automations', 'overview') }),
    rotateToken: useMutation({ mutationFn: (id: string) => post<InstanceView>(`/api/instances/${id}/rotate-token`), onSuccess: () => refresh('instances', 'instance') }),
    runInstance: useMutation({ mutationFn: ({ id, input }: { id: string; input: Record<string, unknown> }) => post<{ runId: string }>(`/api/instances/${id}/run`, { input }), onSuccess: () => refresh('runs', 'overview', 'instances') }),
    saveConnection: useMutation({
      mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) => (id ? patch<ConnectionView>(`/api/connections/${id}`, body) : post<ConnectionView>('/api/connections', body)),
      onSuccess: () => refresh('connections'),
    }),
    deleteConnection: useMutation({ mutationFn: (id: string) => del(`/api/connections/${id}`), onSuccess: () => refresh('connections') }),
    cancelRun: useMutation({ mutationFn: (id: string) => post<{ cancelled: boolean }>(`/api/runs/${id}/cancel`), onSuccess: () => refresh('run', 'runs', 'overview') }),
  };
}
