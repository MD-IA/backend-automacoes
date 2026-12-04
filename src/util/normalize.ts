/** Remove tudo que não é dígito. */
export const digitsOnly = (v: unknown): string => String(v ?? '').replace(/\D/g, '');

/** Aceita número ou string; devolve '' para null/undefined. */
export const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

/**
 * Converte "yyyy-MM-dd" (com ou sem hora) ou "dd/MM/yyyy" para "dd/MM/yyyy".
 * Parse manual de propósito: `new Date('1990-05-10').toLocaleDateString()` depende do fuso
 * do servidor e pode devolver o dia anterior.
 */
export function toBrDate(v: unknown): string {
  const s = str(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return isValidYmd(+iso[1]!, +iso[2]!, +iso[3]!) ? `${iso[3]}/${iso[2]}/${iso[1]}` : '';
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s);
  if (br) return isValidYmd(+br[3]!, +br[2]!, +br[1]!) ? s : '';
  return '';
}

/** "dd/MM/yyyy" -> "dd/MM" (aniversário). */
export const birthdayOf = (brDate: string): string => (brDate ? brDate.split('/').slice(0, 2).join('/') : '');

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1900 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** "SILVA, JOAO DA" -> "Joao Da Silva"; "MARIA souza" -> "Maria Souza". */
export function formatPersonName(raw: unknown): string {
  const nome = str(raw);
  if (!nome) return '';
  const titleCase = (s: string) =>
    s
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
      .join(' ');
  if (!nome.includes(',')) return titleCase(nome);
  const [sobrenome = '', resto = ''] = nome.split(',');
  return titleCase(`${resto.trim()} ${sobrenome.trim()}`);
}

/** Data de hoje (yyyy-MM-dd) no fuso informado. */
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Subtrai `days` dias de uma data yyyy-MM-dd (aritmética em UTC, sem surpresa de horário de verão). */
export function minusDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10);
}
