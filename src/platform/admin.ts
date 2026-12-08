import type { AutomationDef } from './automation.js';
import { ValidationError } from './automation.js';
import type { Platform } from './platform.js';
import { validateSchedule } from './scheduler.js';

const zodIssues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }) => e.issues.map((i) => (i.path.length ? `${i.path.map(String).join('.')}: ` : '') + i.message).join('; ');

/** Valida o que a configuração de uma automação pode receber (usado pela API e pela CLI): agendamento, conexões e config. */
export function validateSettingsInput(p: Platform, def: AutomationDef, v: { config?: Record<string, unknown>; connections?: Record<string, string>; scheduleCron?: string | null; scheduleTz?: string }): void {
  if (v.scheduleCron) {
    if (!def.triggers?.schedule) throw new ValidationError(`A automação "${def.id}" não aceita agendamento`);
    try {
      validateSchedule(v.scheduleCron, v.scheduleTz ?? 'America/Sao_Paulo');
    } catch (e) {
      throw new ValidationError(e instanceof Error ? e.message : String(e));
    }
  }
  for (const [role, id] of Object.entries(v.connections ?? {})) {
    if (!id) continue;
    const req = def.connections?.[role];
    if (!req) throw new ValidationError(`A automação não tem o papel de conexão "${role}"`);
    const c = p.connections.getPublic(id);
    if (!c) throw new ValidationError(`Conexão "${id}" não existe`);
    if (!req.systems.includes(c.system)) throw new ValidationError(`Conexão "${id}" é do sistema "${c.system}", mas "${role}" aceita: ${req.systems.join(', ')}`);
  }
  if (def.config) {
    const r = def.config.safeParse(v.config ?? {});
    if (!r.success) throw new ValidationError(`Configuração inválida: ${zodIssues(r.error)}`);
  }
}

export function slugify(text: string): string {
  const s = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return s.length >= 2 ? s : `item-${s || 'x'}`;
}

export function uniqueId(base: string, exists: (id: string) => boolean): string {
  let id = base;
  for (let i = 2; exists(id); i++) id = `${base}-${i}`;
  return id;
}
