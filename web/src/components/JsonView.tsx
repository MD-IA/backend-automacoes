import { useState } from 'react';
import { cn } from '../lib/cn';
import { CopyButton } from './ui';

export function JsonView({ value, className, maxHeight = 360, collapsed }: { value: unknown; className?: string; maxHeight?: number; collapsed?: boolean }) {
  const [open, setOpen] = useState(!collapsed);
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (value === undefined || value === null) return <span className="text-muted">—</span>;
  return (
    <div className={cn('rounded-lg border bg-surface-2', className)}>
      <div className="flex items-center justify-between gap-2 px-2.5 py-1">
        <button className="text-xs font-medium text-muted hover:text-fg" onClick={() => setOpen(!open)}>
          {open ? 'Recolher' : 'Expandir'}
        </button>
        <CopyButton text={text} />
      </div>
      {open && (
        <pre className="scroll-thin overflow-auto border-t px-3 py-2.5 font-mono text-[12.5px] leading-relaxed break-words whitespace-pre-wrap" style={{ maxHeight }}>
          {text}
        </pre>
      )}
    </div>
  );
}
