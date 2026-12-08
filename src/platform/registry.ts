import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AutomationDef, WebhookRoute } from './automation.js';

const ID = /^[a-z0-9][a-z0-9-]{1,62}$/;

export class Registry {
  private readonly map = new Map<string, AutomationDef>();

  register(def: AutomationDef): void {
    if (!ID.test(def.id)) throw new Error(`id de automação inválido: "${def.id}" (minúsculas, números e hífen)`);
    if (this.map.has(def.id)) throw new Error(`Automação duplicada: "${def.id}"`);
    if (typeof def.run !== 'function') throw new Error(`Automação "${def.id}" sem função run`);
    if (!def.webhooks?.length) throw new Error(`Automação "${def.id}" sem webhooks: o painel não teria como chamá-la`);
    for (const r of def.webhooks) {
      const owner = this.webhookRoute(r.path);
      if (owner) throw new Error(`Rota de webhook "${r.path}" já usada pela automação "${owner.def.id}"`);
    }
    this.map.set(def.id, def);
  }

  get(id: string): AutomationDef | undefined {
    return this.map.get(id);
  }

  list(): AutomationDef[] {
    return [...this.map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  webhookRoute(path: string): { def: AutomationDef; route: WebhookRoute } | undefined {
    for (const def of this.map.values()) {
      const route = def.webhooks?.find((r) => r.path === path);
      if (route) return { def, route };
    }
    return undefined;
  }
}

/**
 * Descobre as automações: cada subpasta de `dir` com index.js (build) ou index.ts (desenvolvimento)
 * que exporta uma automação como default.
 */
export async function discoverAutomations(dir: string): Promise<AutomationDef[]> {
  if (!existsSync(dir)) return [];
  const found: AutomationDef[] = [];
  for (const name of readdirSync(dir).sort()) {
    const folder = join(dir, name);
    if (!statSync(folder).isDirectory()) continue;
    const file = ['index.js', 'index.ts'].map((f) => join(folder, f)).find((f) => existsSync(f));
    if (!file) continue;
    const mod = (await import(pathToFileURL(file).href)) as { default?: AutomationDef };
    if (!mod.default || typeof mod.default.run !== 'function') throw new Error(`${name}/index: exporte uma automação com defineAutomation() como default`);
    found.push(mod.default);
  }
  return found;
}
