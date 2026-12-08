let tz = 'America/Sao_Paulo';
export const setTimezone = (v: string) => (tz = v);

const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('pt-BR', { timeZone: tz, ...opts });
export const formatDateTime = (ms: number | null | undefined) => (ms ? fmt({ day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(ms) : '—');
export const formatShort = (ms: number | null | undefined) => (ms ? fmt({ day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(ms) : '—');
export const formatTime = (ms: number) => fmt({ hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(ms);
export const formatDay = (ymd: string) => {
  const [y, m, d] = ymd.split('-');
  return `${d}/${m}${y ? '' : ''}`;
};

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${Math.round(s % 60)} s`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min`;
}

export function relativeTime(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return '—';
  const diff = ms - now;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat('pt-BR', { numeric: 'auto' });
  if (abs < 45_000) return diff < 0 ? 'agora há pouco' : 'em instantes';
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), 'minute');
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), 'hour');
  return rtf.format(Math.round(diff / 86_400_000), 'day');
}

export const formatNumber = (n: number) => new Intl.NumberFormat('pt-BR').format(n);
export const formatPercent = (r: number | null) => (r === null ? '—' : `${Math.round(r * 100)}%`);

export const TRIGGER_LABEL: Record<string, string> = { webhook: 'Webhook', schedule: 'Agendada', manual: 'Manual', inbox: 'Entrada', api: 'API' };

/** Resume uma expressão cron em português, para os casos comuns. */
export function describeCron(cron: string | null | undefined): string {
  if (!cron) return 'Sem agendamento';
  const p = cron.trim().split(/\s+/);
  if (p.length !== 5) return cron;
  const [min, hour, dom, mon, dow] = p as [string, string, string, string, string];
  const pad = (v: string) => v.padStart(2, '0');
  if (min.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') return `A cada ${min.slice(2)} minutos`;
  if (min === '*' && hour === '*' && dom === '*' && mon === '*' && dow === '*') return 'A cada minuto';
  if (/^\d+$/.test(min) && hour === '*' && dom === '*' && mon === '*' && dow === '*') return `Toda hora, no minuto ${min}`;
  if (/^\d+$/.test(min) && hour.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') return `A cada ${hour.slice(2)} horas`;
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === '*' && mon === '*') {
    const at = `${pad(hour)}:${pad(min)}`;
    if (dow === '*') return `Todo dia às ${at}`;
    const names = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
    if (dow === '1-5') return `Dias úteis às ${at}`;
    if (/^[\d,]+$/.test(dow)) return `${dow.split(',').map((d) => names[Number(d) % 7]).join(', ')} às ${at}`;
  }
  return cron;
}
