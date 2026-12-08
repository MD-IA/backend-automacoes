import { useState } from 'react';
import type { JsonSchema } from '../api/types';
import { Field, Input, Select, Textarea, Toggle } from './ui';

const humanize = (k: string) => k.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

function typeOf(s: JsonSchema): string {
  if (s.enum) return 'enum';
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') : s.type;
  if (t) return t;
  const alt = s.anyOf?.find((x) => x.type && x.type !== 'null');
  return alt ? typeOf(alt) : 'json';
}

/**
 * Formulário gerado a partir de um JSON Schema (o mesmo zod que valida a automação no servidor).
 * Campos vazios saem do objeto. Tipos complexos (listas, objetos) viram JSON editável.
 */
export function SchemaForm({ schema, value, onChange }: { schema: JsonSchema | null; value: Record<string, unknown>; onChange: (v: Record<string, unknown>) => void }) {
  const props = Object.entries(schema?.properties ?? {});
  if (!schema || !props.length) return <p className="text-sm text-muted">Esta automação não tem campos para preencher aqui.</p>;
  const required = new Set(schema.required ?? []);
  const set = (k: string, v: unknown) => {
    const next = { ...value };
    if (v === undefined || v === '' || (typeof v === 'number' && Number.isNaN(v))) delete next[k];
    else next[k] = v;
    onChange(next);
  };
  return (
    <div className="space-y-4">
      {props.map(([k, s]) => {
        const t = typeOf(s);
        const label = s.title ?? humanize(k);
        const hint = s.description ?? (s.default !== undefined ? `Padrão: ${String(s.default)}` : undefined);
        const v = value[k];
        if (t === 'boolean')
          return (
            <div key={k} className="flex items-start justify-between gap-4">
              <div><p className="text-[13px] font-medium">{label}</p>{hint && <p className="text-xs text-muted">{hint}</p>}</div>
              <Toggle checked={v === true} onChange={(c) => set(k, c ? true : undefined)} label={label} />
            </div>
          );
        return (
          <Field key={k} label={label} hint={hint} required={required.has(k)}>
            {(id) => {
              if (t === 'enum')
                return (
                  <Select id={id} value={v === undefined ? '' : String(v)} onChange={(e) => set(k, e.target.value || undefined)}>
                    {!required.has(k) && <option value="">{s.default !== undefined ? `Padrão (${String(s.default)})` : '—'}</option>}
                    {s.enum!.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
                  </Select>
                );
              if (t === 'integer' || t === 'number')
                return <Input id={id} type="number" min={s.minimum} max={s.maximum} step={t === 'integer' ? 1 : 'any'} placeholder={s.default !== undefined ? String(s.default) : undefined} value={v === undefined ? '' : String(v)} onChange={(e) => set(k, e.target.value === '' ? undefined : Number(e.target.value))} />;
              if (t === 'string')
                return <Input id={id} type={s['x-secret'] ? 'password' : s.format === 'uri' ? 'url' : 'text'} autoComplete="off" placeholder={s.default !== undefined ? String(s.default) : s['x-secret'] ? '••••••••' : undefined} value={typeof v === 'string' ? v : ''} onChange={(e) => set(k, e.target.value)} />;
              return <JsonField id={id} value={v} onChange={(nv) => set(k, nv)} />;
            }}
          </Field>
        );
      })}
    </div>
  );
}

function JsonField({ id, value, onChange }: { id: string; value: unknown; onChange: (v: unknown) => void }) {
  const [text, setText] = useState(value === undefined ? '' : JSON.stringify(value, null, 2));
  const [bad, setBad] = useState(false);
  return (
    <>
      <Textarea id={id} rows={4} value={text} aria-invalid={bad} onChange={(e) => setText(e.target.value)} onBlur={() => {
        if (!text.trim()) return (setBad(false), onChange(undefined));
        try { onChange(JSON.parse(text)); setBad(false); } catch { setBad(true); }
      }} />
      {bad && <p className="text-xs text-danger">JSON inválido.</p>}
    </>
  );
}
