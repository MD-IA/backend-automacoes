import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { setTimezone } from '../lib/format';
import { del, get, patch, post, qs, setCsrf } from './client';
import type { AutomationInfo, ConnectionView, ErrorGroup, EventRow, InboxRow, InstanceView, ItemRow, ItemStatus, Me, Overview, Page, RunDetail, RunSummary, SearchHit } from './types';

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

export const useRunEvents = (id: string, p: { level?: string; kind?: string; q?: string }, live: boolean) =>
  useQuery({
    queryKey: ['run-events', id, p],
    queryFn: () => get<{ items: EventRow[]; lastId: number }>(`/api/runs/${id}/events` + qs({ ...p, limit: 3000 })),
    refetchInterval: live ? 2000 : false,
    placeholderData: keepPreviousData,
  });

export const useRunItems = (id: string, p: { status?: ItemStatus; q?: string }, live: boolean) =>
  useQuery({
    queryKey: ['run-items', id, p],
    queryFn: () => get<{ items: ItemRow[]; lastId: number }>(`/api/runs/${id}/items` + qs({ ...p, limit: 2000 })),
    refetchInterval: live ? 3000 : false,
    placeholderData: keepPreviousData,
  });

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
