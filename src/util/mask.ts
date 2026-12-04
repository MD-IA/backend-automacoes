import type { Contact } from '../types.js';

/** "Joao Da Silva" -> "Joao D. S."; nome único -> "A***". */
export function maskName(name: string): string {
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  if (parts.length === 1) return `${parts[0]!.charAt(0)}***`;
  return [parts[0], ...parts.slice(1).map((p) => `${p.charAt(0)}.`)].join(' ');
}

/** Mantém só os últimos `keep` dígitos; separadores ficam como estão. */
export function maskDigits(value: string, keep: number): string {
  const total = value.replace(/\D/g, '').length;
  let seen = 0;
  return value.replace(/\d/g, (d) => (++seen <= total - keep ? '*' : d));
}

/** Máscara para exibição em relatório/prévia. Datas e ids ficam visíveis para dar para conferir o mapeamento. */
export function maskContact(c: Contact): Contact {
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.metadata)) metadata[k] = k.toLowerCase() === 'cpf' ? maskDigits(v, 2) : v;
  return { sourceId: c.sourceId, name: maskName(c.name), phoneNumber: maskDigits(c.phoneNumber, 4), metadata };
}
