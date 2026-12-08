import { supabase } from "./supabase";

/**
 * Cliente da API do hub de automações. O painel é servido pelo próprio hub, então por padrão a API
 * está na mesma origem. Em desenvolvimento (vite em outra porta) use VITE_HUB_API_URL.
 * A autenticação é o mesmo login do painel: o access_token do Supabase vai como Bearer.
 */
const BASE = (import.meta.env.VITE_HUB_API_URL ?? "").replace(/\/+$/, "");

export class HubError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new HubError("Faça login no painel", 401);
  return { authorization: `Bearer ${token}` };
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, headers: { ...(await authHeaders()), ...(init.headers ?? {}) } });
  } catch (err) {
    if (err instanceof HubError) throw err;
    throw new HubError("Não foi possível falar com o hub de automações", 0);
  }
  if (!res.ok) {
    let message = `Erro ${res.status} no hub`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* resposta sem JSON */
    }
    throw new HubError(message, res.status);
  }
  return res;
}

export async function hubGet<T>(path: string, params?: Record<string, string | number | boolean | undefined | null>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null && v !== "") qs.set(k, String(v));
  const res = await request(qs.size ? `${path}?${qs}` : path);
  return (await res.json()) as T;
}

export async function hubPost<T>(path: string): Promise<T> {
  const res = await request(path, { method: "POST" });
  return (await res.json()) as T;
}

/** Baixa um arquivo autenticado (ex.: CSV dos itens) e dispara o download no navegador. */
export async function hubDownload(path: string, fallbackName: string): Promise<void> {
  const res = await request(path);
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ───────── tipos da API ─────────

export type RunStatus = "queued" | "running" | "ok" | "partial" | "ignored" | "failed" | "cancelled" | "interrupted";
export type TriggerType = "webhook" | "schedule" | "manual" | "api";
export type ItemStatus = "ok" | "failed" | "skipped";
export type EventLevel = "debug" | "info" | "warn" | "error";

export interface RunSummary {
  id: string;
  automationId: string;
  automationName: string;
  scope: string | null;
  painelAutomationId: string | null;
  trigger: TriggerType;
  status: RunStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  itemsOk: number;
  itemsFailed: number;
  itemsSkipped: number;
  error: string | null;
  progress: { done: number; total?: number; note?: string } | null;
}

export interface RunDetail extends RunSummary {
  automationVersion: string | null;
  input: unknown;
  result: unknown;
  parentRunId: string | null;
  eventCounts: Partial<Record<EventLevel, number>>;
  live: boolean;
}

export interface RunEvent {
  id: number;
  runId: string;
  ts: number;
  level: EventLevel;
  kind: "log" | "step" | "http" | "progress" | "system";
  step: string | null;
  message: string;
  data: unknown;
}

export interface RunItem {
  id: number;
  runId: string;
  ts: number;
  key: string;
  status: ItemStatus;
  label: string | null;
  detail: string | null;
  error: string | null;
}

export interface ErrorGroup {
  source: "item" | "event";
  message: string;
  count: number;
  samples: Array<{ key?: string; label?: string | null; eventId?: number }>;
  firstAt: number;
  lastAt: number;
}

export interface HubAutomation {
  id: string;
  name: string;
  description: string | null;
  version: string;
  webhooks: string[];
  lastRun: RunSummary | null;
}

export interface Overview {
  now: number;
  totals: Record<"24h" | "7d" | "30d", Partial<Record<RunStatus, number>>>;
  daily: Array<{ day: string; ok: number; partial: number; failed: number; other: number }>;
  running: RunSummary[];
  attention: RunSummary[];
  automations: Array<{ id: string; name: string; lastRun: RunSummary | null; successRate7d: number | null; runs7d: number }>;
}

export type SearchHit<T> = T & { automationId: string; runStatus: RunStatus | null; scope: string | null; runAt: number | null };

// ───────── formatação ─────────

export const STATUS_LABEL: Record<RunStatus, string> = {
  queued: "Na fila",
  running: "Executando",
  ok: "Sucesso",
  partial: "Parcial",
  ignored: "Ignorada",
  failed: "Falhou",
  cancelled: "Cancelada",
  interrupted: "Interrompida",
};

export const TRIGGER_LABEL: Record<TriggerType, string> = {
  webhook: "Webhook",
  schedule: "Agendamento",
  manual: "Manual",
  api: "API",
};

const dateFmt = new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "medium" });
export const fmtDate = (t: number | null | undefined) => (t ? dateFmt.format(new Date(t)) : "—");

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—";
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function fmtAgo(t: number | null | undefined, now = Date.now()): string {
  if (!t) return "—";
  const s = Math.round((now - t) / 1000);
  if (s < 60) return "agora";
  const m = Math.round(s / 60);
  if (m < 60) return `há ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
}

export const isActive = (s: RunStatus) => s === "running" || s === "queued";
